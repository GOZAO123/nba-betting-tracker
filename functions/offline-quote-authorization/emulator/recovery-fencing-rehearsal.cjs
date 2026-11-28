'use strict';
const assert=require('node:assert/strict');
const {mappingFixture}=require('../../offline-mapping-rehearsal-fixtures.cjs');
const {retireTrustedMapping}=require('../../offline-trusted-mapping-inventory');
const {makeSimulatedRecoveryAuthority}=require('../recovery-fence-rehearsal-fixture.cjs');
const {PERMIT_ROOT}=require('../scope-bound-approval.cjs');
const {INTENT_ROOT}=require('../durable-custody.cjs');

async function rehearseFenced({good,db,row,owner,owned,budget,counter,say,now,paths}){
 const {BINDING,SOURCE,ESPN,JOURNAL,PROVIDER_REG,ESPN_REG,TEAM_RECEIPT,QUOTE_RECEIPT}=paths;
 const packet=await good.acquire();
 assert.equal(packet.schemaVersion,3);
 assert.equal(good.espnPayload.events[0].date,good.espnPayload.events[1].date);
 const review=await good.approve(packet);
 const {independent}=good;
 const firstGeneration=independent.current();
 const denied={status:'DENIED'},failed={status:'ATTEMPT_FAILED'};
 const baselineHttp=['fixture','espn'];
 const approvals={};
 const labels=['happy','lost','timeout','outage','beforeClaim','claimAbort','claimAck','claimedOnly',
  'quotaDenied','afterQuota','uncertainHttp','swapped','stale','afterRecovery'];
 for(const label of labels){
  const intent=good.quoteApproval(review,packet);
  assert.deepEqual(await good.provision(intent),{status:'ISSUED'});
  const permitPath=PERMIT_ROOT+intent.intentId,historyPath=INTENT_ROOT+intent.intentId;
  const [permit,history]=await Promise.all([row(permitPath),row(historyPath)]);
  assert.equal(permit.schemaVersion,3);
  assert.deepEqual(history.body.approval.body.generation,firstGeneration);
  approvals[label]={intent,permitPath,historyPath,permit,history};
 }
 const incompatible=good.quoteApproval(review,packet);
 const substituted=good.signedApproval(incompatible,{...firstGeneration,epoch:2});
 assert.deepEqual(await good.provision(incompatible,{readApprovedIntent:async()=>substituted}),denied);
 assert.equal(await row(PERMIT_ROOT+incompatible.intentId),undefined);
 const {happy,swapped}=approvals;
 const alternativePermit={...swapped.permit,expiresAtMs:swapped.permit.expiresAtMs-1000};
 const alternativeHistory=good.signAlternateIssuance(swapped.intent.intentId,
  alternativePermit,swapped.history.body.approval);
 const sourcePaths=[BINDING+good.fixtureId,SOURCE+packet.provider.reference,ESPN+packet.espn.reference,
  JOURNAL+good.fixtureId,JOURNAL+good.fixtureId+'/events/000001',good.mapping.headPath,good.mapping.revisionPath,
  ...review.pairs.flatMap(pair=>[PROVIDER_REG+pair.providerParticipantId,ESPN_REG+pair.espnTeamId])];
 const snapshot=await Promise.all([...sourcePaths,happy.permitPath,happy.historyPath].map(async path=>[path,await row(path)]));
 assert.ok(snapshot.every(([,record])=>record));
 good.restart();
 assert.equal(good.service,null);

 const fenced=(overrides={},timeout=2000)=>good.fenceFor(firstGeneration,{...independent.authority,...overrides},timeout);
 const collect=(record,config={},request=owner)=>good.collect(record.intent,config,request);
 const remains=async(record,claimed)=>assert.equal((await row(record.permitPath)).claimedAtMs!==null,claimed);
 const unchanged=()=>good.assertEffects(baselineHttp,1,1);
 for(const config of [
  {recoveryFence:undefined},{recoveryFence:{epoch:1}},{durableCustody:undefined},
  {recoveryFence:good.fenceFor({...firstGeneration,scopeId:'synthetic-other-scope'})},
  {recoveryFence:good.fenceFor({...firstGeneration,epoch:2})},
  {recoveryFence:good.fenceFor({...firstGeneration,mappingDigest:'a'.repeat(64)})},
  {expectedFixtureId:'synthetic-other-fixture'}
 ])assert.deepEqual(await collect(happy,config),denied);
 for(const data of [{authorizationVersion:2},{epoch:2},{permitId:happy.intent.intentId}])
  assert.deepEqual(await collect(happy,{}, {...owner,data}),denied);
 await db.doc(happy.historyPath).set(swapped.history);
 assert.deepEqual(await collect(happy),denied);
 await db.doc(happy.historyPath).set(happy.history);
 assert.equal(independent.has(happy.intent.intentId),false);
 await unchanged();

 const {outage,lost,timeout,beforeClaim,claimAbort,claimAck,claimedOnly}=approvals;
 let lostCalls=0,timeoutCalls=0;
 assert.deepEqual(await collect(outage,{recoveryFence:fenced({consume(){throw Error('Synthetic authority outage');}})}),denied);
 await remains(outage,false);
 assert.equal(independent.has(outage.intent.intentId),false);
 assert.deepEqual(await collect(lost,{recoveryFence:fenced({consume(attempt){
  lostCalls++;assert.equal(independent.authority.consume(attempt),true);throw Error('Synthetic lost consumption response');
 }})}),denied);
 assert.deepEqual(await collect(timeout,{recoveryFence:fenced({consume(attempt){
  timeoutCalls++;assert.equal(independent.authority.consume(attempt),true);return new Promise(()=>{});
 }},10)}),denied);
 assert.deepEqual([lostCalls,timeoutCalls],[1,1]);
 assert.deepEqual(await collect(beforeClaim,{recoveryFence:fenced({isCurrent(){throw Error('Synthetic loss after consumption');}})}),denied);
 good.abortNextClaim();
 assert.deepEqual(await collect(claimAbort),denied);
 for(const record of [lost,timeout,beforeClaim,claimAbort]){
  assert.equal(independent.has(record.intent.intentId),true);
  await remains(record,false);
  assert.deepEqual(await collect(record),denied);
 }
 good.loseNextClaim();
 assert.deepEqual(await collect(claimAck),denied);
 await remains(claimAck,true);
 assert.equal((await good.authorizeOnly(claimedOnly.intent)).status,'CLAIMED');
 for(const record of [claimAck,claimedOnly]){
  assert.equal(independent.has(record.intent.intentId),true);
  await db.doc(record.permitPath).set(record.permit);
  assert.deepEqual(await collect(record),denied);
  await remains(record,false);
 }
 await unchanged();

 // Swap to another valid signed issuance for the same identity after consume.
 let swapCalls=0;
 assert.deepEqual(await collect(swapped,{recoveryFence:fenced({async consume(attempt){
  swapCalls++;assert.equal(independent.authority.consume(attempt),true);
  const write=db.batch();
  write.set(db.doc(swapped.permitPath),alternativePermit);
  write.set(db.doc(swapped.historyPath),alternativeHistory);
  await write.commit();
  return true;
 }})}),denied);
 await remains(swapped,false);
 assert.equal(swapCalls,1);
 assert.deepEqual(await collect(swapped),denied);

 let retryConsumes=0;
 good.retryClaimWithChange(()=>db.doc(outage.historyPath).delete());
 assert.deepEqual(await collect(outage,{recoveryFence:fenced({consume(attempt){
  retryConsumes++;return independent.authority.consume(attempt);
 }})}),denied);
 assert.equal(retryConsumes,1);
 assert.equal(good.didRetry(),true);
 await remains(outage,false);
 await db.doc(outage.historyPath).set(outage.history);
 assert.deepEqual(await collect(outage),denied);
 await unchanged();
 say('Authority loss, timeouts, Firestore failure, digest substitution and SDK retry burned admitted attempts without collection effects');

 const {quotaDenied,afterQuota,uncertainHttp}=approvals;
 await budget.set(counter(5));
 assert.deepEqual(await collect(quotaDenied),failed);
 await remains(quotaDenied,true);
 await good.assertEffects(baselineHttp,1,5);
 await budget.set(counter(1));
 let currentChecks=0;
 assert.deepEqual(await collect(afterQuota,{recoveryFence:fenced({isCurrent(generation){
  currentChecks++;
  if(currentChecks===4)throw Error('Synthetic worker interruption after quota');
  return independent.authority.isCurrent(generation);
 }})}),failed);
 await remains(afterQuota,true);
 await good.assertEffects(baselineHttp,1,3);
 await budget.set(counter(1));
 let ambiguousCredentials=0,ambiguousAttempts=0;
 assert.deepEqual(await collect(uncertainHttp,{
  getApiKey:async()=>{ambiguousCredentials++;return 'SYNTHETIC_UNCERTAIN_RESPONSE';},
  fetchImpl:async()=>{ambiguousAttempts++;throw Error('Synthetic lost response after dispatch');}
 }),failed);
 assert.deepEqual([ambiguousCredentials,ambiguousAttempts],[1,1]);
 await remains(uncertainHttp,true);
 await good.assertEffects(baselineHttp,1,3);
 await budget.set(counter(1));
 for(const record of [quotaDenied,afterQuota,uncertainHttp]){
  assert.equal(independent.has(record.intent.intentId),true);
  await db.doc(record.permitPath).set(record.permit);
  assert.deepEqual(await collect(record),denied);
 }
 await unchanged();
 say('Quota rejection, interruption before credentials and ambiguous dispatch admitted no retry');

 const concurrent=await Promise.all([collect(happy),collect(happy)]);
 assert.deepEqual(concurrent.map(result=>result.status).sort(),['DENIED','LINKED_UNREVIEWED']);
 const successHttp=[...baselineHttp,'catalogue','odds'];
 await good.assertEffects(successHttp,3,3);
 assert.deepEqual(await collect(happy),denied);
 const receipts=[...good.created].filter(path=>path.startsWith(TEAM_RECEIPT)||path.startsWith(QUOTE_RECEIPT));
 assert.equal(receipts.length,2);
 const quote=(await row(receipts.find(path=>path.startsWith(QUOTE_RECEIPT)))).quote;
 for(const [side,outcomeId] of [['Over','92001'],['Under','92002']]){
  const original=good.quoteFixture.bookmakerOdds['betano.pt'].markets['91001'].outcomes[outcomeId].players['93001'];
  assert.equal(quote.outcomes[side].price,original.price);
  assert.equal(quote.outcomes[side].changedAt,original.changedAt);
 }
 for(const flag of ['bookmakerVerified','espnPlayerVerified','captureAllowed'])assert.equal(quote[flag],false);
 await db.doc(happy.permitPath).set(happy.permit);
 assert.deepEqual(await collect(happy),denied);
 await db.doc(happy.historyPath).set(happy.history);
 assert.deepEqual(await collect(happy),denied);
 const restored=db.batch();
 for(const [path,record] of snapshot)restored.set(db.doc(path),record);
 await restored.commit();
 assert.deepEqual(await collect(happy),denied);
 await remains(happy,false);
 await good.assertEffects(successHttp,3,3);
 say('Fenced restart returned LINKED_UNREVIEWED with 3/6 budget and four injected HTTP attempts; Firestore restore and replay denied');

 const rolledBack=makeSimulatedRecoveryAuthority(firstGeneration);
 const restoredFence=good.fenceFor(firstGeneration,rolledBack.authority);
 assert.equal((await good.authorizeOnly(happy.intent,{recoveryFence:restoredFence})).status,'CLAIMED');
 console.log('LIMITATION: Restoring both authorization stores reactivated the permit at the claim gate');

 const {stale,afterRecovery}=approvals;
 let staleCredentials=0,staleHttp=0;
 assert.deepEqual(await collect(stale,{
  async getApiKey(){
   staleCredentials++;
   independent.advance({...firstGeneration,epoch:2});
   return 'SYNTHETIC_STALE_WORKER_ONLY';
  },
  async fetchImpl(){staleHttp++;throw Error('Unexpected stale dispatch');}
 }),failed);
 assert.deepEqual([staleCredentials,staleHttp],[1,0]);
 await remains(stale,true);
 assert.deepEqual(await collect(afterRecovery),denied);
 assert.deepEqual(await collect(afterRecovery,{recoveryFence:good.fenceFor()}),denied);
 await remains(afterRecovery,false);
 await good.assertEffects(successHttp,3,5);

 const next=mappingFixture(good.fixtureId,now,{scopeId:good.mapping.row.scopeId,revision:2,
  expectedFixtureIds:good.mapping.row.fixtureIds});
 independent.advance({...independent.current(),epoch:3,mappingRevision:2,mappingDigest:next.row.digest});
 await db.doc(next.revisionPath).create(next.row);owned.add(next.revisionPath);
 assert.equal(await retireTrustedMapping({db,authority:good.mapping.authorityFor(),
  replacement:next.authority,now:()=>now+1000}),true);
 owned.add(good.mapping.retiredPath);
 await db.doc(good.mapping.headPath).set(good.mapping.head);
 await db.doc(good.mapping.retiredPath).delete();
 assert.deepEqual(await collect(afterRecovery),denied);
 assert.deepEqual(await collect(afterRecovery,{recoveryFence:good.fenceFor()}),denied);
 await remains(afterRecovery,false);
 await good.assertEffects(successHttp,3,5);
 say('Epoch advancement fenced an old worker before HTTP and denied old permits after mapping retirement was restored away');
 console.log('RECOVERY_FENCING_EMULATOR_PASSED');
}

module.exports={rehearseFenced};
