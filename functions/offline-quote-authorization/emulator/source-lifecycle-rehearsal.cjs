'use strict';
const assert=require('node:assert/strict');
const {randomUUID,generateKeyPairSync,createPublicKey,sign}=require('node:crypto');
const {PROJECT,AUTH,FIRESTORE,assertDemoEnvironment,assertEmulatorsRunning}=require('./environment.cjs');
assertDemoEnvironment();
const {makeOfflineSourceAcquisition}=require('../../offline-source-acquisition');
const {makeScopeBoundPermitProvisioner,INTENT_ROOT}=require('../permit-provisioning.cjs');
const {PERMIT_ROOT,makeScopeBoundApprovalSchema}=require('../scope-bound-approval.cjs');
const {makeFixtureBoundAuthorization}=require('../fixture-bound-authorization.cjs');
const {makeOfflineCustodyVerifier,signEnvelope,approvalBody,readEnvelope,issuanceBody}=require('../durable-custody.cjs');
const {makeOfflineFixedTransportCollection}=require('../fixed-transport-collection.cjs');
const {makeOfflineLinkedQuoteCollector}=require('../../offline-one-quote-approval');
const {normalizeOfflineQuoteScope,resolveOfflineQuoteSelection}=require('../../provider-player-quote-snapshot');
const {makeOfflineFixtureReviewJournal}=require('../../offline-fixtures-review-journal-firestore');
const {makeOfflineFixtureEspnReviewPacket:makePacket}=require('../../offline-fixture-espn-review-packet');
const {sanitizeOfflineEspnScoreboard:sanitizeScoreboard}=require('../../offline-espn-scoreboard-custody');
const {BUDGET_PATH}=require('../../offline-identity-quota-firestore-reserve');
const {fixture,catalog}=require('../../one-quote-rehearsal-fixtures');

const {mappingFixture}=require('../../offline-mapping-rehearsal-fixtures.cjs');
const {readTrustedMapping,retireTrustedMapping}=require('../../offline-trusted-mapping-inventory');
const {makeRecoveryFence,recoveryGeneration}=require('../recovery-fence.cjs');
const {makeSimulatedRecoveryAuthority}=require('../recovery-fence-rehearsal-fixture.cjs');
const {rehearseFenced}=require('./recovery-fencing-rehearsal.cjs');
const {makeOfflineQuotaAuthority}=require('../../offline-protected-quota');
const {makeSimulatedQuotaAuthority}=require('../../offline-quota-rehearsal-fixture');
const {rehearseProtectedQuota}=require('./quota-restoration-rehearsal.cjs');
const unifiedMode=process.argv[2]==='--unified-transport';
const quotaMode=process.argv[2]==='--quota-restoration'||unifiedMode;
const fencedMode=process.argv[2]==='--recovery-fencing'||quotaMode;
const durableMode=process.argv[2]==='--durable-custody'||fencedMode;
const sameTipoff=process.argv[2]==='--same-tipoff'||durableMode;
const NOW=Date.parse('2026-11-23T16:00:00.000Z');
const START=NOW+10800000;
const iso=ms=>new Date(ms).toISOString();
const id=()=>randomUUID().replace(/-/g,'');
const APPROVAL='_internal/fixtureTeamDiscovery/approvals/';
const SOURCE='_internal/teamEvidence/fixtureTeamSnapshots/';
const ESPN='_internal/teamReview/espnSnapshots/';
const BINDING='_internal/teamReview/sourceBindings/';
const JOURNAL='_internal/teamReview/fixtureJournals/';
const PROVIDER_REG='_internal/teamReview/globalProviderIds/';
const ESPN_REG='_internal/teamReview/globalEspnIds/';
const TEAM_RECEIPT='_internal/teamEvidence/providerSnapshots/';
const QUOTE_RECEIPT='_internal/quoteEvidence/providerObservations/';
const credential='SYNTHETIC_SOURCE_LIFECYCLE_ONLY';
const writePrefixes=[APPROVAL,SOURCE,ESPN,BINDING,JOURNAL,PROVIDER_REG,ESPN_REG,PERMIT_ROOT,INTENT_ROOT,TEAM_RECEIPT,QUOTE_RECEIPT];
const pairs=[{providerParticipantId:'5001',espnTeamId:'13'},{providerParticipantId:'5002',espnTeamId:'14'}];

function scoreboardEvent(eventId='401987654',start=START,ids=['13','14']){
 return {id:eventId,date:iso(start),status:{type:{state:'pre',name:'STATUS_SCHEDULED',completed:false}},
  season:{type:2},competitions:[{competitors:[
   {homeAway:'home',team:{id:ids[0],displayName:'Synthetic ESPN Home'}},
   {homeAway:'away',team:{id:ids[1],displayName:'Synthetic ESPN Away'}}
  ]}]};
}


async function rehearseDurable({good,db,row,owner,idToken,owned,say}){
 const packet=await good.acquire();
 assert.equal(packet.schemaVersion,3);
 assert.equal(good.espnPayload.events[0].date,good.espnPayload.events[1].date);
 const bindingPath=BINDING+good.fixtureId;
 const providerPath=SOURCE+packet.provider.reference,espnPath=ESPN+packet.espn.reference;
 const provider=await row(providerPath),espn=await row(espnPath);
 const mutated=structuredClone(espn);
 mutated.scoreboard.events[1].competitions[0].competitors[0].team.displayName='Synthetic Tampered Team';
 await db.doc(espnPath).set(mutated);
 assert.equal((await good.service.bindSources(owner)).status,'SOURCE_UNAVAILABLE');
 assert.equal(await row(bindingPath),undefined);
 await db.doc(espnPath).set(espn);
 const binds=await Promise.all([good.service.bindSources(owner),good.service.bindSources(owner)]);
 assert.deepEqual(binds.map(result=>result.status).sort(),['REPLAY_BLOCKED','STORED']);
 const binding=await row(bindingPath);
 assert.equal(binding.schemaVersion,3);
 assert.equal(binding.packetDigest,packet.packetDigest);
 assert.ok(readEnvelope(good.restoreVerifier(),'SOURCE_BINDING',binding.provenance));
 assert.deepEqual(espn.scoreboard,sanitizeScoreboard(good.espnPayload));

 good.advance(1000);
 good.setReview(packet);
 const forgedBinding={...binding,provenance:{...binding.provenance,signature:'A'.repeat(86)}};
 await db.doc(bindingPath).set(forgedBinding);
 assert.notEqual((await good.service.reviewSources(owner)).status,'APPROVED');
 assert.equal(await row(JOURNAL+good.fixtureId),undefined);
 await db.doc(bindingPath).set(binding);
 assert.deepEqual(await good.service.reviewSources(owner),{status:'APPROVED',revision:1});
 const review=await row(JOURNAL+good.fixtureId+'/events/000001');
 const intent=good.quoteApproval(review,packet);
 const missingId=good.quoteApproval(review,packet);
 const denied={status:'DENIED'};
 assert.deepEqual(await good.provision(missingId,{readApprovedIntent:async()=>missingId}),denied);
 const tamperedApproval=good.signedApproval(missingId);
 tamperedApproval.body.intent={...missingId,scope:{...missingId.scope,line:21.5}};
 assert.deepEqual(await good.provision(missingId,{readApprovedIntent:async()=>tamperedApproval}),denied);
 good.abortNextIssuance();
 assert.deepEqual(await good.provision(missingId),denied);
 assert.equal(await row(PERMIT_ROOT+missingId.intentId),undefined);
 assert.equal(await row(INTENT_ROOT+missingId.intentId),undefined);
 const issued=await Promise.all([good.provision(intent),good.provision(intent)]);
 assert.deepEqual(issued.map(result=>result.status).sort(),['DENIED','ISSUED']);
 const retireIntent=good.quoteApproval(review,packet);
 assert.deepEqual(await good.provision(retireIntent),{status:'ISSUED'});
 const permitPath=PERMIT_ROOT+intent.intentId,historyPath=INTENT_ROOT+intent.intentId;
 const permit=await row(permitPath),history=await row(historyPath);
 assert.equal(permit.schemaVersion,2);
 const issuance=readEnvelope(good.restoreVerifier(),'PERMIT_ISSUANCE',history);
 assert.deepEqual(issuance.permit,permit);
 assert.deepEqual(issuance.approval.body.intent,intent);

 good.restart();
 assert.equal(good.service,null);
 say('Signed binding, operator intent and atomic issuance persisted and verified with freshly pinned public keys');
 async function denyCollection(overrides={},request=owner,decision=intent){
  assert.deepEqual(await good.collect(decision,overrides,request),denied);
  assert.equal((await row(permitPath)).claimedAtMs,null);
  await good.assertEffects(['fixture','espn'],1,1);
 }

 for(const overrides of [
  {durableCustody:undefined},{durableCustody:{}},{mappingAuthority:undefined},
  {durableCustody:good.restoreVerifier('synthetic-other-scope')},
  {expectedFixtureId:'synthetic-different-fixture'},
  {scope:{...intent.scope,line:21.5}}
 ])await denyCollection(overrides);
 await denyCollection({}, {...owner,data:{schemaVersion:1}});
 await denyCollection({}, {...owner,data:{custodyScopeId:'fake'}});
 await db.doc(bindingPath).set(forgedBinding);
 await denyCollection();
 const {provenance,custodyScopeId,...downlevel}=binding;
 await db.doc(bindingPath).set({...downlevel,schemaVersion:2});
 const legacyPermit=makeScopeBoundApprovalSchema(normalizeOfflineQuoteScope).create(intent.scope,{
  fixtureId:intent.fixtureId,reviewRevision:intent.reviewRevision,reviewEventDigest:intent.reviewEventDigest,
  sourcePacketDigest:intent.sourcePacketDigest,participant1Id:intent.scope.participant1Id,
  participant2Id:intent.scope.participant2Id,startTime:START,validUntilMs:permit.expiresAtMs
 },permit.issuedAtMs,permit.expiresAtMs);
 assert.ok(legacyPermit);
 await db.doc(permitPath).set(legacyPermit);
 await denyCollection({durableCustody:undefined});
 await denyCollection();
 await db.doc(permitPath).set(permit);
 await db.doc(bindingPath).delete();
 await denyCollection();
 await db.doc(bindingPath).set(binding);

 await db.doc(espnPath).set(mutated);
 await denyCollection();
 await db.doc(espnPath).set(espn);
 await db.doc(providerPath).set({...provider,receivedAt:iso(NOW+1)});
 await denyCollection();
 await db.doc(providerPath).set(provider);

 await db.doc(historyPath).delete();
 await denyCollection();
 await db.doc(historyPath).set(await row(INTENT_ROOT+retireIntent.intentId));
 await denyCollection();
 await db.doc(historyPath).set(history);

 const forgedId='e'.repeat(32);
 await db.doc(PERMIT_ROOT+forgedId).create(permit);owned.add(PERMIT_ROOT+forgedId);
 await denyCollection({},owner,{...intent,intentId:forgedId});
 assert.equal((await row(PERMIT_ROOT+forgedId)).claimedAtMs,null);

 for(const path of [bindingPath,historyPath]){
  const url='http://'+FIRESTORE+'/v1/projects/'+PROJECT+'/databases/(default)/documents/'+path;
  for(const method of ['GET','PATCH','DELETE']){
   const response=await fetch(url,{method,headers:{Authorization:'Bearer '+idToken,'Content-Type':'application/json'},
    ...(method==='PATCH'?{body:JSON.stringify({fields:{marker:{stringValue:'synthetic-browser'}}})}:{}),
    redirect:'error',signal:AbortSignal.timeout(10000)});
   assert.equal(response.status,403);
  }
 }
 good.retryClaimWithChange(()=>db.doc(historyPath).delete());
 await denyCollection();
 assert.equal(good.didRetry(),true);
 await db.doc(historyPath).set(history);
 say('Missing, forged, downgraded or substituted custody records left permits unclaimed without quota, credentials or HTTP');

 const collected=await Promise.all([good.collect(intent),good.collect(intent)]);
 assert.deepEqual(collected.map(result=>result.status).sort(),['DENIED','LINKED_UNREVIEWED']);
 await good.assertEffects(['fixture','espn','catalogue','odds'],3,3);
 assert.deepEqual(await good.collect(intent),denied);
 assert.deepEqual(await row(historyPath),history);
 assert.deepEqual(await row(bindingPath),binding);
 assert.deepEqual(await row(providerPath),provider);
 assert.deepEqual(await row(espnPath),espn);
 const receiptPaths=[...good.created].filter(path=>path.startsWith(TEAM_RECEIPT)||path.startsWith(QUOTE_RECEIPT));
 assert.equal(receiptPaths.length,2);
 const quote=(await row(receiptPaths.find(path=>path.startsWith(QUOTE_RECEIPT)))).quote;
 for(const [side,outcomeId] of [['Over','92001'],['Under','92002']]){
  const original=good.quoteFixture.bookmakerOdds['betano.pt'].markets['91001'].outcomes[outcomeId].players['93001'];
  assert.equal(quote.outcomes[side].price,original.price);
  assert.equal(quote.outcomes[side].changedAt,original.changedAt);
 }
 for(const flag of ['bookmakerVerified','espnPlayerVerified','captureAllowed'])assert.equal(quote[flag],false);
 say('Durable restart returned LINKED_UNREVIEWED with 3/6 budget, four injected HTTP attempts and immutable private receipts');

 // This isolation-only raw Admin restoration models a consistent backup
 // rollback. Use the authorization gate directly so no transport can run.
 await db.doc(permitPath).set(permit);
 assert.equal((await good.authorizeOnly(intent)).status,'CLAIMED');
 console.log('LIMITATION: Consistent Admin restoration made a claimed permit usable at the claim gate');

 const next=mappingFixture(good.fixtureId,NOW,{scopeId:good.mapping.row.scopeId,revision:2,
  expectedFixtureIds:good.mapping.row.fixtureIds});
 await db.doc(next.revisionPath).create(next.row);owned.add(next.revisionPath);
 assert.equal(await retireTrustedMapping({db,authority:good.mapping.authorityFor(),
  replacement:next.authority,now:()=>NOW+1000}),true);
 owned.add(good.mapping.retiredPath);
 assert.deepEqual(await good.collect(retireIntent),denied);
 assert.deepEqual(await good.collect(retireIntent,{mappingAuthority:next.authority}),denied);
 await db.doc(good.mapping.headPath).set(good.mapping.head);
 assert.deepEqual(await good.collect(retireIntent),denied);
 assert.equal((await row(PERMIT_ROOT+retireIntent.intentId)).claimedAtMs,null);
 await good.assertEffects(['fixture','espn','catalogue','odds'],3,3);
 say('Retired mapping denied a different unclaimed permit before and after head restoration');
 console.log('DURABLE_CUSTODY_EMULATOR_PASSED');
}

async function main(){
 await assertEmulatorsRunning();
 const {initializeApp,deleteApp}=require('firebase-admin/app');
 const {getAuth}=require('firebase-admin/auth');
 const {getFirestore}=require('firebase-admin/firestore');
 const app=initializeApp({projectId:PROJECT});
 const auth=getAuth(app),db=getFirestore(app);
 const owned=new Set(),users=[];
 const budget=db.doc(BUDGET_PATH);
 let quotaClock=NOW;
 const sharedQuota=quotaMode?makeSimulatedQuotaAuthority({now:()=>quotaClock}):null;
 const counter=reserved=>({utcDay:iso(NOW).slice(0,10),reserved,limit:6,lastReservedAt:iso(NOW)});
 const say=message=>console.log('PASS: '+message);
 async function row(path){return (await db.doc(path).get()).data();}
 try{
  const uid='source-rehearsal-'+randomUUID(),email=uid+'@example.invalid',password=randomUUID()+'-Synthetic!';
  await auth.createUser({uid,email,password,emailVerified:true});
  users.push(uid);
  const login=await fetch('http://'+AUTH+'/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-emulator-key',{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
   headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password,returnSecureToken:true})
  });
  assert.equal(login.ok,true);
  const {idToken}=await login.json();
  const decoded=await auth.verifyIdToken(idToken);
  assert.equal(decoded.uid,uid);assert.equal(decoded.aud,PROJECT);assert.equal(decoded.email_verified,true);
  const owner={auth:{uid,token:{email_verified:true}},data:{}};
  await budget.create(counter(0));
  owned.add(BUDGET_PATH);

  async function scenario(mode='',initial=0,mappingOptions={}){
   await budget.set(counter(initial));
   const fixtureId='synthetic-source-'+id(),approvalId=id(),approvalPath=APPROVAL+approvalId;
   await db.doc(approvalPath).create({issuedAtMs:NOW-1000,expiresAtMs:mode==='expired'?NOW:NOW+60000,claimedAtMs:null});
   owned.add(approvalPath);
   const selected=sameTipoff&&mode!=='legacy-evidence';
   const companionFixtureId='synthetic-source-'+id();
   const mapping=selected?mappingFixture(fixtureId,NOW,{
    scopeId:'synthetic-'+id(),expectedFixtureIds:[fixtureId,companionFixtureId],...mappingOptions
   }):null;
   if(mapping){
    for(const [path,value] of [[mapping.headPath,mapping.head],[mapping.revisionPath,mapping.row]]){
     await db.doc(path).create(value);owned.add(path);
     assert.deepEqual(await row(path),value);
    }
   }
   let mappingAuthority=mapping?.authority;
   let signingKeys=durableMode?Array.from({length:3},()=>generateKeyPairSync('ed25519')):null;
   const bundledPublicKeys=signingKeys?.map(key=>key.publicKey.export({type:'spki',format:'pem'}));
   function restoreVerifier(scopeId='synthetic-'+fixtureId){
    if(!bundledPublicKeys)return undefined;
    const [sourcePublicKey,operatorPublicKey,issuerPublicKey]=bundledPublicKeys.map(key=>createPublicKey(key));
    return makeOfflineCustodyVerifier({scopeId,sourcePublicKey,operatorPublicKey,issuerPublicKey});
   }
   let durableCustody=restoreVerifier();
   const signer=index=>bytes=>sign(null,bytes,signingKeys[index].privateKey);
   const independent=fencedMode?makeSimulatedRecoveryAuthority({authorizationVersion:3,
    scopeId:'synthetic-'+fixtureId,epoch:1,mappingScopeId:mapping.row.scopeId,
    mappingRevision:mapping.row.revision,mappingDigest:mapping.row.digest,
    ...(quotaMode?{requireProtectedQuota:true}:{})}):null;
   function fenceFor(generation=independent.current(),authority=independent.authority,timeoutMs=2000){
    return makeRecoveryFence({...generation,authority,timeoutMs});
   }
   let recoveryFence=independent?fenceFor():undefined;
   let quotaAuthority=quotaMode?makeOfflineQuotaAuthority({authority:sharedQuota.authority}):undefined;
   let abortIssuance=false,abortClaim=false,loseClaim=false;
   const created=new Set(),http=[];
   let keys=0,clock=NOW,bindingApproval=null,reviewApproval=null,tamperBeforeTx=null,skipTransactions=0;
   let retryChange=null,retried=false;
   const providerFixture={
    fixtureId,sportId:11,tournamentId:132,statusId:0,hasOdds:true,startTime:iso(START),
    updatedAt:iso(NOW-60000),participant1Id:'5001',participant2Id:'5002',
    participant1Name:'Synthetic Provider One',participant2Name:'Synthetic Provider Two'
   };
   const alternative=scoreboardEvent('401987655',selected?START:START+7200000,['91','92']);
   if(mode==='duplicate-event')alternative.id='401987654';
   if(mode==='same-teams')alternative.competitions=scoreboardEvent().competitions;
   const espnPayload={events:[scoreboardEvent(),alternative]};
   const quoteFixture={...fixture(),fixtureId,startTime:iso(START)};
   for(const outcome of Object.values(quoteFixture.bookmakerOdds['betano.pt'].markets['91001'].outcomes))
    for(const player of Object.values(outcome.players))player.changedAt=iso(NOW-120000);
   const guarded={
    doc:path=>db.doc(path),collection:path=>db.collection(path),getAll:(...refs)=>db.getAll(...refs),
    async runTransaction(work,options){
     if(tamperBeforeTx&&skipTransactions--===0){const mutate=tamperBeforeTx;tamperBeforeTx=null;await mutate();}
     let writes;
     const result=await db.runTransaction(async tx=>{
      if(retryChange&&retried){const change=retryChange;retryChange=null;await change();}
      const pending=[];
      const track=(kind,ref,value)=>{
       assert.ok(ref.path===BUDGET_PATH||writePrefixes.some(prefix=>ref.path.startsWith(prefix)), 'unexpected synthetic write path');
       tx[kind](ref,value);
       pending.push([kind,ref.path]);
      };
      const output=await work({
       get:ref=>tx.get(ref),create:(ref,value)=>track('create',ref,value),
       update:(ref,value)=>track('update',ref,value),set:(ref,value)=>track('set',ref,value),
       delete:ref=>track('delete',ref)
      });
      if(abortIssuance&&pending.some(([kind,path])=>kind==='create'&&path.startsWith(INTENT_ROOT))){
       abortIssuance=false;
       throw Error('Synthetic abort after permit and history writes were queued');
      }
      if(abortClaim&&pending.some(([kind,path])=>kind==='update'&&path.startsWith(PERMIT_ROOT))){
       abortClaim=false;
       throw Error('Synthetic crash before claim commit');
      }
      if(retryChange&&pending.some(([kind,path])=>kind==='update'&&path.startsWith(PERMIT_ROOT))){
       retried=true;
       throw Object.assign(Error('Synthetic retryable commit failure'),{code:10});
      }
      writes=pending;
      return output;
     },options);
     for(const [kind,path] of writes){
      if(kind==='create'){owned.add(path);created.add(path);}
      if(kind==='set'&&(path.startsWith(PROVIDER_REG)||path.startsWith(ESPN_REG)))owned.add(path);
     }
     if(loseClaim&&writes.some(([kind,path])=>kind==='update'&&path.startsWith(PERMIT_ROOT))){
      loseClaim=false;
      throw Error('Synthetic loss of claim acknowledgement');
     }
     if(writes.some(([kind,path])=>
       (mode==='claim-lost'&&kind==='update'&&path===approvalPath)||
       (mode==='quota-lost'&&kind==='set'&&path===BUDGET_PATH)||
       (mode==='source-lost'&&kind==='create'&&path.startsWith(SOURCE))||
       (mode==='binding-lost'&&kind==='create'&&path.startsWith(BINDING))))
      throw Error('Synthetic lost acknowledgement');
     return result;
    }
   };

   function requireProviderOptions(url,options){
    assert.equal(url.origin,'https://api.oddspapi.io');
    assert.ok(url.searchParams.get('apiKey')===credential,'synthetic provider credential required');
    assert.equal(options.redirect,'error');assert.equal(options.credentials,'omit');
    assert.equal(options.method,'GET');assert.ok(options.signal instanceof AbortSignal);
    url.searchParams.delete('apiKey');
   }

   const config={
    enabled:true,db:guarded,ownerUid:uid,discoveryApprovalId:approvalId,fixtureId,fixtureStartMs:START,now:()=>clock,mappingAuthority,
    ...(durableMode?{durableCustody,signSource:signer(0)}:{}),
    ...(quotaMode?{recoveryFence,quotaAuthority}:{}),
    async getApiKey(){
     keys++;
     assert.equal((await row(approvalPath)).claimedAtMs,NOW);
     assert.equal((await budget.get()).data().reserved,initial+1);
     return credential;
    },
    async providerFetch(target,options){
     http.push('fixture');
     const url=new URL(target);requireProviderOptions(url,options);
     assert.equal(url.pathname,'/v4/fixtures');
     assert.deepEqual(Object.fromEntries(url.searchParams),{sportId:'11',tournamentId:'132',language:'en',statusId:'0',hasOdds:'true',bookmakers:'betano.pt'});
     if(mode==='fixture-http')return new Response(null,{status:503});
     return Response.json(mode==='fixture-invalid'?[{...providerFixture,participant1Id:null}]:[providerFixture]);
    },
    async espnFetch(target,options){
     http.push('espn');
     const url=new URL(target);
     assert.equal(url.origin,'https://site.api.espn.com');
     assert.equal(url.pathname,'/apis/site/v2/sports/basketball/nba/scoreboard');
     assert.deepEqual(Object.fromEntries(url.searchParams),{dates:'20261123'});
     assert.deepEqual(options.headers,{Accept:'application/json'});
     assert.equal(options.credentials,'omit');assert.equal(options.redirect,'error');
     if(mode==='espn-http')return new Response(null,{status:500});
     const payload=mode==='espn-invalid'?{events:[{id:null}]}:
      mode==='espn-ambiguous'?{events:[scoreboardEvent(),scoreboardEvent('401987656',START,['15','16'])]}:espnPayload;
     const response=Response.json(payload);
     return {ok:true,redirected:false,url:target,headers:response.headers,body:response.body};
    },
    async readApprovedBinding(...args){assert.deepEqual(args,[]);return bindingApproval;},
    async readApprovedReview(...args){assert.deepEqual(args,[]);return reviewApproval;}
   };
   let service=makeOfflineSourceAcquisition(config);
   function assertEffects(expected,secretCount,slots){
    assert.deepEqual(http,expected,mode);assert.equal(keys,secretCount,mode);
    return budget.get().then(snapshot=>assert.equal(snapshot.data().reserved,slots,mode));
   }
   async function acquire(){
    assert.deepEqual(await service.discoverProvider(owner),{status:'STORED_UNREVIEWED'});
    await assertEffects(['fixture'],1,initial+1);
    assert.deepEqual(await service.captureEspn(owner),{status:'STORED'});
    await assertEffects(['fixture','espn'],1,initial+1);
    const packet=await service.loadPrivatePacket(owner);
    assert.ok(packet);assert.equal(packet.approved,false);
    assert.equal(packet.provider.fixtureId,fixtureId);
    assert.equal(packet.espn.eventId,espnPayload.events[0].id);
    bindingApproval={
     fixtureId,providerReference:packet.provider.reference,
     espnReference:packet.espn.reference,packetDigest:packet.packetDigest
    };
    return packet;
   }
   function setReview(packet,action='APPROVE',selectedPairs=pairs,expectedRevision=0){
    reviewApproval={packetDigest:packet.packetDigest,action,expectedRevision,
     reviewerReference:'SYNTHETIC_OPERATOR_REVIEW',pairs:action==='APPROVE'?selectedPairs:null};
   }
   async function approve(packet){
    assert.deepEqual(await service.bindSources(owner),{status:'STORED'});
    clock+=1000;
    setReview(packet);
    assert.deepEqual(await service.reviewSources(owner),{status:'APPROVED',revision:1});
    return row(JOURNAL+fixtureId+'/events/000001');
   }
   function quoteApproval(review,packet){
    return {
     schemaVersion:1,intentId:id(),fixtureId,
     scope:{participant1Id:'5001',participant2Id:'5002',startTime:iso(START),playerName:'Synthetic D832 Athlete',family:'PTS',line:20.5},
     reviewRevision:review.revision,reviewEventDigest:review.eventDigest,sourcePacketDigest:packet.packetDigest,
     approvedAtMs:clock,intentExpiresAtMs:clock+120000,maxPermitLifetimeMs:60000
    };
   }
   function signedApproval(decision,generation=recoveryGeneration(recoveryFence)){
    return signEnvelope(durableCustody,'OPERATOR_INTENT',approvalBody(decision,generation),signer(1));
   }
   function provision(decision,overrides={}){
    return makeScopeBoundPermitProvisioner({
     enabled:true,ownerUid:uid,db:guarded,now:()=>clock,normalizeOfflineQuoteScope,
     makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence,
     ...(durableMode?{signIssuance:signer(2)}:{}),
     readApprovedIntent:async()=>durableMode?signedApproval(decision):decision,...overrides
    })(owner);
   }
   function authorizationConfig(decision){
    return {enabled:true,db:guarded,ownerUid:uid,approvalId:decision.intentId,
     expectedFixtureId:fixtureId,scope:decision.scope,now:()=>clock,normalizeOfflineQuoteScope,
     makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence,quotaAuthority};
   }
   function collect(decision,overrides={},request=owner){
    return makeOfflineFixedTransportCollection({
     ...authorizationConfig(decision),resolveOfflineQuoteSelection,makeOfflineLinkedQuoteCollector,
     async readPrivateEvidence(path){assert.ok(created.has(path));return row(path);},
     async getApiKey(){
      keys++;assert.equal((await budget.get()).data().reserved,initial+3);
      assert.equal((await row(PERMIT_ROOT+decision.intentId)).claimedAtMs,clock);
      return credential;
     },
     async fetchImpl(target,options){
      const url=new URL(target);requireProviderOptions(url,options);
      const isCatalogue=url.pathname==='/v4/markets';
      assert.ok(isCatalogue||url.pathname==='/v4/odds-by-tournaments');
      http.push(isCatalogue?'catalogue':'odds');
      return Response.json(isCatalogue?catalog():[quoteFixture]);
     },...overrides
    })(request);
   }
   return {get service(){return service;},config,assertEffects,acquire,approve,setReview,quoteApproval,provision,collect,created,fixtureId,
    signedApproval,restoreVerifier,abortNextIssuance:()=>{abortIssuance=true;},
    abortNextClaim:()=>{abortClaim=true;},loseNextClaim:()=>{loseClaim=true;},
    signAlternateIssuance:(permitId,permit,approval)=>signEnvelope(durableCustody,'PERMIT_ISSUANCE',
     issuanceBody(permitId,permit,approval),signer(2)),
    independent,fenceFor,
    authorizeOnly:(decision,overrides={})=>makeFixtureBoundAuthorization({...authorizationConfig(decision),...overrides})(owner),
    restart(){
     signingKeys=null;service=null;
     delete config.signSource;delete config.durableCustody;delete config.mappingAuthority;
     mapping.authority=null;
     mappingAuthority=mapping.authorityFor();durableCustody=restoreVerifier();
     if(independent)recoveryFence=fenceFor();
     if(quotaMode)quotaAuthority=makeOfflineQuotaAuthority({authority:sharedQuota.authority});
    },
    providerFixture,espnPayload,quoteFixture,approvalPath,mapping,companionFixtureId,
    retryClaimWithChange:change=>{retryChange=change;},didRetry:()=>retried&&retryChange===null,
    changeApproval:change=>{bindingApproval={...bindingApproval,...change};},
    tamperBeforeBinding:work=>{tamperBeforeTx=work;skipTransactions=selected?1:0;},
    advance:ms=>{clock+=ms;}
   };
  }

  const good=await scenario();
  if(quotaMode){
   await rehearseProtectedQuota({good,db,row,owner,owned,budget,counter,say,now:NOW,sharedQuota,
    unifiedMode,setQuotaClock:tick=>{quotaClock=tick;},paths:{BINDING,SOURCE,ESPN,JOURNAL,PROVIDER_REG,ESPN_REG,TEAM_RECEIPT,QUOTE_RECEIPT}});
   return;
  }
  if(fencedMode){
   await rehearseFenced({good,db,row,owner,owned,budget,counter,say,now:NOW,
    paths:{BINDING,SOURCE,ESPN,JOURNAL,PROVIDER_REG,ESPN_REG,TEAM_RECEIPT,QUOTE_RECEIPT}});
   return;
  }
  if(durableMode){
   await rehearseDurable({good,db,row,owner,idToken,owned,say});
   return;
  }
  assert.deepEqual(await good.service.discoverProvider({...owner,data:{fixtureId:'browser-override'}}),{status:'DENIED'});
  assert.deepEqual(await good.service.discoverProvider({...owner,auth:{...owner.auth,uid:'synthetic-other'}}),{status:'DENIED'});
  assert.deepEqual(await good.service.captureEspn({...owner,auth:{...owner.auth,token:{email_verified:false}}}),{status:'DENIED'});
  assert.equal((await row(good.approvalPath)).claimedAtMs,null);
  await good.assertEffects([],0,0);
  say('Unauthorized discovery, acquisition and browser overrides leave quota 0/6 and no HTTP');

  if(sameTipoff){
   assert.ok(await db.runTransaction(tx=>readTrustedMapping({db,tx,authority:good.mapping.authority,fixtureId:good.fixtureId,now:NOW})));
   for(const data of [{eventId:'401987655'},{pairs},{complete:true}]){
    assert.equal(await good.service.loadPrivatePacket({...owner,data}),null);
    assert.deepEqual(await good.service.bindSources({...owner,data}),{status:'DENIED'});
   }
   assert.throws(()=>makeOfflineSourceAcquisition({...good.config,mappingAuthority:{complete:true}}),TypeError);
  }
  const packet=await good.acquire();
  const pPath=SOURCE+packet.provider.reference,ePath=ESPN+packet.espn.reference;
  const provider=await row(pPath),espn=await row(ePath);
  assert.equal(provider.capturedAt,iso(NOW));
  assert.equal(provider.digest,packet.provider.snapshotDigest);
  assert.equal(provider.records[0].participant1Name,good.providerFixture.participant1Name);
  assert.equal(espn.capturedAt,iso(NOW));
  assert.equal(espn.scoreboard.events[0].competitions[0].competitors[0].team.id,'13');
  assert.deepEqual(espn.scoreboard,sanitizeScoreboard(good.espnPayload));
  if(sameTipoff){
   assert.equal(espn.scoreboard.events[0].date,espn.scoreboard.events[1].date);
   assert.equal(packet.schemaVersion,2);
   assert.equal(packet.selection.inventoryDigest,good.mapping.row.digest);
   assert.equal(packet.selection.espnEventId,espn.scoreboard.events[0].id);
  }
  assert.equal(await row(BINDING+good.fixtureId),undefined);
  assert.deepEqual(await good.service.reviewSources(owner),{status:'DENIED'});
  const forged=makeOfflineSourceAcquisition({...good.config,readApprovedBinding:()=>({
   fixtureId:good.fixtureId,providerReference:packet.provider.reference,espnReference:packet.espn.reference,
   packetDigest:packet.packetDigest
  })});
  assert.deepEqual(await forged.bindSources(owner),{status:'DENIED'});
  assert.equal(await forged.loadPrivatePacket(owner),null);
  good.changeApproval({providerReference:'ODDSPAPI_FIXTURES_'+'0'.repeat(32)});
  assert.deepEqual(await good.service.bindSources(owner),{status:'DENIED'});
  good.changeApproval({providerReference:packet.provider.reference,espnReference:'ESPN_CAPTURE_'+'0'.repeat(32)});
  assert.deepEqual(await good.service.bindSources(owner),{status:'DENIED'});
  good.changeApproval({espnReference:packet.espn.reference});
  // Alter an unselected event after preview. The event-specific packet digest
  // stays identical, so the full custody pin must be checked in the bind transaction.
  good.tamperBeforeBinding(async()=>{
   const altered=structuredClone(espn.scoreboard);
   altered.events[1].competitions[0].competitors[0].team.displayName='Synthetic Tampered Team';
   await db.doc(ePath).update({scoreboard:altered});
  });
  assert.deepEqual(await good.service.bindSources(owner),{status:'SOURCE_UNAVAILABLE'});
  assert.equal(await row(BINDING+good.fixtureId),undefined);
  assert.deepEqual(await row(pPath),provider);
  await db.doc(ePath).set(espn);
  say('No acquisition pins, reference substitution and transaction-time full scoreboard tampering fail closed');

  if(sameTipoff){
   assert.deepEqual(await good.service.bindSources(owner),{status:'STORED'});
   const head=db.doc(good.mapping.headPath);
   await head.update({revision:2});
   good.setReview(packet);
   assert.notEqual((await good.service.reviewSources(owner)).status,'APPROVED');
   await head.set(good.mapping.head);
   good.setReview(packet,'APPROVE',[{...pairs[0],espnTeamId:'14'},{...pairs[1],espnTeamId:'13'}]);
   assert.equal((await good.service.reviewSources(owner)).status,'REVISION_CONFLICT');
   assert.equal(await row(JOURNAL+good.fixtureId),undefined);
   good.advance(1000);
   good.setReview(packet);
   const reviews=await Promise.all([good.service.reviewSources(owner),good.service.reviewSources(owner)]);
   assert.equal(reviews.filter(result=>result.status==='APPROVED').length,1);
  }
  const review=sameTipoff?await row(JOURNAL+good.fixtureId+'/events/000001'):await good.approve(packet);
  const binding=await row(BINDING+good.fixtureId);
  assert.deepEqual(binding,{
   schemaVersion:packet.schemaVersion,fixtureId:good.fixtureId,providerReference:packet.provider.reference,espnReference:packet.espn.reference,
   providerDigest:packet.provider.snapshotDigest,espnDigest:packet.espn.digest,packetDigest:packet.packetDigest,
   ...(sameTipoff?{selection:packet.selection}:{})
  });
  assert.deepEqual(await good.service.bindSources(owner),{status:'REPLAY_BLOCKED'});
  assert.deepEqual(await row(BINDING+good.fixtureId),binding);
  assert.deepEqual(review.pairs,pairs);
  assert.equal((await row(JOURNAL+good.fixtureId)).latestEventDigest,review.eventDigest);
  for(const pair of pairs){
   const expected={schemaVersion:1,...pair,fixtureIds:[good.fixtureId]};
   assert.deepEqual(await row(PROVIDER_REG+pair.providerParticipantId),expected);
   assert.deepEqual(await row(ESPN_REG+pair.espnTeamId),expected);
  }
  const intent=good.quoteApproval(review,packet);
  if(sameTipoff){
   const head=db.doc(good.mapping.headPath);
   const eventPath=JOURNAL+good.companionFixtureId+'/events/000002';
   await db.doc(eventPath).create({synthetic:true});owned.add(eventPath);
   assert.deepEqual(await good.provision(intent),{status:'DENIED'});
   await db.doc(eventPath).delete();
   await head.delete();
   assert.deepEqual(await good.provision(intent),{status:'DENIED'});
   assert.equal(await row(INTENT_ROOT+intent.intentId),undefined);
   await head.create(good.mapping.head);
   const unrelated=PROVIDER_REG+'5030';
   await db.doc(unrelated).create({schemaVersion:1,providerParticipantId:'5030',espnTeamId:'13',fixtureIds:[good.fixtureId]});
   owned.add(unrelated);
   assert.deepEqual(await good.provision(intent),{status:'DENIED'});
   await db.doc(unrelated).delete();
  }
  assert.deepEqual(await good.provision(intent),{status:'ISSUED'});
  const permit=await row(PERMIT_ROOT+intent.intentId);
  assert.deepEqual(await row(INTENT_ROOT+intent.intentId),{
   schemaVersion:1,scopeDigest:permit.scopeDigest,issuedAtMs:permit.issuedAtMs,expiresAtMs:permit.expiresAtMs
  });
  assert.equal(permit.claimedAtMs,null);
  assert.equal(permit.sourcePacketDigest,binding.packetDigest);
  assert.deepEqual(await good.provision(intent),{status:'DENIED'});
  await good.assertEffects(['fixture','espn'],1,1);
  if(sameTipoff){
   const head=db.doc(good.mapping.headPath);
   const bindingDoc=db.doc(BINDING+good.fixtureId);
   const malformed={complete:true};
   const foreignFixture=mappingFixture('synthetic-external-fixture',NOW,{scopeId:good.mapping.row.scopeId}).authority;
   const foreignScope=mappingFixture(good.fixtureId,NOW,{scopeId:'synthetic-different-scope'}).authority;
   const changedOrientation=good.mapping.authorityFor({homeProviderParticipantId:'5001'});
   const changedExpectedEvent=good.mapping.authorityFor({expectedEventId:packet.espn.eventId});
   const narrowerScope=good.mapping.authorityFor({expectedFixtureIds:[good.fixtureId]});
   for(const mappingAuthority of [undefined,malformed,foreignFixture,foreignScope,changedOrientation,
    changedExpectedEvent,narrowerScope]){
    const newIntent={...intent,intentId:id()};
    assert.deepEqual(await good.provision(newIntent,{mappingAuthority}),{status:'DENIED'});
    assert.equal(await row(INTENT_ROOT+newIntent.intentId),undefined);
    assert.deepEqual(await good.collect(intent,{mappingAuthority}),{status:'DENIED'});
   }
   for(const data of [{schemaVersion:1},{mappingAuthority:malformed},{eventId:'401987655'}])
    assert.deepEqual(await good.collect(intent,{}, {...owner,data}),{status:'DENIED'});
   for(const change of [{espnEventId:'401987655'},{inventoryRevision:2},{inventoryDigest:'0'.repeat(64)},
    {inventoryScopeId:'synthetic-different-scope'},{inventoryExpiresAtMs:NOW+60000},
    {homeProviderParticipantId:'5001'},{expectedEventId:packet.espn.eventId}]){
    await bindingDoc.update({selection:{...binding.selection,...change}});
    assert.deepEqual(await good.collect(intent),{status:'DENIED'});
   }
   await bindingDoc.set(binding);
   await head.update({revision:2});
   assert.deepEqual(await good.collect(intent),{status:'DENIED'});
   await head.set(good.mapping.head);
   for(const index of [0,1]){
    const altered=structuredClone(espn.scoreboard);
    altered.events[index].competitions[0].competitors[0].team.displayName='Synthetic Changed Team';
    await db.doc(ePath).update({scoreboard:altered});
    assert.deepEqual(await good.collect(intent),{status:'DENIED'});
    await db.doc(ePath).set(espn);
   }
   say('Real provision and claim factories denied incompatible versions, authority pins, browser input and scoreboard substitutions');
   good.retryClaimWithChange(()=>head.delete());
   assert.deepEqual(await good.collect(intent),{status:'DENIED'});
   assert.equal(good.didRetry(),true);
   assert.equal((await row(PERMIT_ROOT+intent.intentId)).claimedAtMs,null);
   await head.create(good.mapping.head);
   await good.assertEffects(['fixture','espn'],1,1);
   const claims=await Promise.all([good.collect(intent),good.collect(intent)]);
   assert.deepEqual(claims.map(result=>result.status).sort(),['DENIED','LINKED_UNREVIEWED']);
   console.log('LIMITATION: A raw Admin head delete and restore without a retirement marker reactivated the original unclaimed permit');
  }else assert.deepEqual(await good.collect(intent),{status:'LINKED_UNREVIEWED'});
  await good.assertEffects(['fixture','espn','catalogue','odds'],3,3);
  assert.equal((await row(PERMIT_ROOT+intent.intentId)).claimedAtMs,permit.issuedAtMs);
  const quotePath=[...good.created].find(path=>path.startsWith(QUOTE_RECEIPT));
  assert.equal([...good.created].filter(path=>path.startsWith(TEAM_RECEIPT)||path.startsWith(QUOTE_RECEIPT)).length,2);
  assert.ok(quotePath);
  const quote=(await row(quotePath)).quote;
  for(const [side,outcomeId] of [['Over','92001'],['Under','92002']]){
   const original=good.quoteFixture.bookmakerOdds['betano.pt'].markets['91001'].outcomes[outcomeId].players['93001'];
   assert.equal(quote.outcomes[side].price,original.price);
   assert.equal(quote.outcomes[side].changedAt,original.changedAt);
  }
  for(const flag of ['bookmakerVerified','espnPlayerVerified','captureAllowed'])assert.equal(quote[flag],false);
  assert.deepEqual(await good.collect(intent),{status:'DENIED'});
  assert.deepEqual(await row(pPath),provider);assert.deepEqual(await row(ePath),espn);
  await good.assertEffects(['fixture','espn','catalogue','odds'],3,3);
  say('Complete source-to-quote chain persisted 3/6 with fixture, ESPN, catalogue and odds HTTP exactly once, immutable evidence and no replay');

  if(sameTipoff){
   good.advance(1000);
   good.setReview(packet,'REVOKE',null,1);
   assert.deepEqual(await good.service.reviewSources(owner),{status:'REVOKED',revision:2});
   for(const replacing of [false,true]){
    const x=await scenario();
    const selectedPacket=await x.acquire();
    const approvedReview=await x.approve(selectedPacket);
    const oldPermit=x.quoteApproval(approvedReview,selectedPacket);
    assert.deepEqual(await x.provision(oldPermit),{status:'ISSUED'});
    const head=db.doc(x.mapping.headPath);
    const next=replacing?mappingFixture(x.fixtureId,NOW,{scopeId:x.mapping.row.scopeId,revision:2,
     expectedFixtureIds:x.mapping.row.fixtureIds}):null;
    if(next){await db.doc(next.revisionPath).create(next.row);owned.add(next.revisionPath);}
    x.retryClaimWithChange(async()=>{
     assert.equal(await retireTrustedMapping({db,authority:x.mapping.authority,
      replacement:next?.authority??null,now:()=>NOW+1000}),true);
     owned.add(x.mapping.retiredPath);
     assert.deepEqual(await row(x.mapping.retiredPath),{schemaVersion:1,revision:1,
      digest:x.mapping.row.digest,retiredAtMs:NOW+1000});
     assert.deepEqual(await row(x.mapping.headPath),next?.head);
     await head.set(x.mapping.head);
    });
    assert.deepEqual(await x.collect(oldPermit),{status:'DENIED'});
    assert.equal(x.didRetry(),true);
    assert.deepEqual(await x.collect(oldPermit),{status:'DENIED'});
    assert.equal((await row(PERMIT_ROOT+oldPermit.intentId)).claimedAtMs,null);
    await x.assertEffects(['fixture','espn'],1,1);
    say(replacing?'Replacement and restored old head on claim retry stayed retired':'Revocation followed by head restoration stayed retired');
    // Remove this isolated fixture's synthetic claims before the next scope.
    for(const pair of pairs){
     await db.doc(PROVIDER_REG+pair.providerParticipantId).delete();
     await db.doc(ESPN_REG+pair.espnTeamId).delete();
    }
   }
   for(const [mode,options] of [
    ['missing',{mutate:row=>{row.forward.pop();}}],
    ['wrong-identities',{mutate:row=>{row.forward[29].providerParticipantId='5999';}}],
    ['reverse-conflict',{mutate:row=>{row.reverse[0].providerParticipantId='5002';}}],
    ['same-teams',{}],['duplicate-event',{}],['wrong-home',{homeProviderParticipantId:'5002'}]
   ]){
    const x=await scenario(mode,0,options);
    assert.deepEqual(await x.service.discoverProvider(owner),{status:'STORED_UNREVIEWED'});
    assert.deepEqual(await x.service.captureEspn(owner),
     {status:mode==='duplicate-event'?'ESPN_CAPTURE_UNAVAILABLE':'STORED'});
    assert.equal(await x.service.loadPrivatePacket(owner),null);
    await x.assertEffects(['fixture','espn'],1,1);
    say(mode+' denied selection with one slot and no added HTTP');
   }
   const lost=await scenario('binding-lost');
   const lostPacket=await lost.acquire();
   assert.equal((await lost.service.bindSources(owner)).status,'STORE_UNAVAILABLE');
   assert.equal((await lost.service.bindSources(owner)).status,'REPLAY_BLOCKED');
   lost.setReview(lostPacket);
   assert.equal((await lost.service.reviewSources(owner)).status,'DENIED');
   assert.equal((await row(BINDING+lost.fixtureId)).packetDigest,lostPacket.packetDigest);
   await lost.assertEffects(['fixture','espn'],1,1);
   const legacy=await scenario('legacy-evidence');
   const legacyPacket=await legacy.acquire();
   assert.equal(legacyPacket.schemaVersion,1);
   const legacyReview=await legacy.approve(legacyPacket);
   const legacyIntent=legacy.quoteApproval(legacyReview,legacyPacket);
   const pretendSelected=mappingFixture(legacy.fixtureId,NOW).authority;
   assert.deepEqual(await legacy.provision(legacyIntent,{mappingAuthority:pretendSelected}),{status:'DENIED'});
   assert.deepEqual(await legacy.provision(legacyIntent),{status:'ISSUED'});
   assert.deepEqual(await legacy.collect(legacyIntent,{mappingAuthority:pretendSelected}),{status:'DENIED'});
   assert.equal((await row(PERMIT_ROOT+legacyIntent.intentId)).claimedAtMs,null);
   await legacy.assertEffects(['fixture','espn'],1,1);
   say('Real selected provision and collection factories reject V1 evidence while legacy issuance remains compatible');
   console.log('SAME_TIPOFF_EMULATOR_PASSED');
   return;
  }
  for(const [mode,initial,http,keys,slots,claimed] of [
   ['expired',0,[],0,0,false],['claim-lost',0,[],0,0,true],['quota-denial',6,[],0,6,true],
   ['quota-lost',0,[],0,1,true],['fixture-http',0,['fixture'],1,1,true],
   ['fixture-invalid',0,['fixture'],1,1,true],['source-lost',0,['fixture'],1,1,true]
  ]){
   const x=await scenario(mode,initial);
   assert.deepEqual(await x.service.discoverProvider(owner),{status:mode==='fixture-invalid'?'NO_STORABLE_FIXTURES':'SOURCE_UNAVAILABLE'});
   assert.equal((await row(x.approvalPath)).claimedAtMs,claimed?NOW:null);
   await x.assertEffects(http,keys,slots);
   assert.equal([...x.created].filter(path=>path.startsWith(SOURCE)).length,Number(mode==='source-lost'));
   if(mode==='source-lost'){
    const committed=await row([...x.created].find(path=>path.startsWith(SOURCE)));
    assert.ok(committed);
    assert.deepEqual(await x.service.captureEspn(owner),{status:'STORED'});
    assert.equal(await x.service.loadPrivatePacket(owner),null);
    await x.assertEffects(['fixture','espn'],1,1);
   }
   assert.deepEqual(await x.service.discoverProvider(owner),{status:'SOURCE_UNAVAILABLE'});
   await x.assertEffects(mode==='source-lost'?['fixture','espn']:http,keys,slots);
   say(mode+' persisted '+slots+'/6, '+keys+' credential reads and '+http.length+' fixture HTTP attempts without replay');
  }

  for(const mode of ['espn-http','espn-invalid','espn-ambiguous']){
   const x=await scenario(mode);
   assert.deepEqual(await x.service.discoverProvider(owner),{status:'STORED_UNREVIEWED'});
   const path=[...x.created].find(path=>path.startsWith(SOURCE));
   const saved=await row(path);
   assert.deepEqual(await x.service.captureEspn(owner),{status:'ESPN_CAPTURE_UNAVAILABLE'});
   assert.deepEqual(await x.service.captureEspn(owner),{status:'DENIED'});
   await x.assertEffects(['fixture','espn'],1,1);
   assert.deepEqual(await row(path),saved);
   assert.equal([...x.created].filter(p=>p.startsWith(ESPN)).length,0);
   say(mode+' left provider evidence unchanged with 1/6 and one HTTP attempt per source');
  }

  const ambiguousBinding=await scenario('binding-lost');
  const ambiguousPacket=await ambiguousBinding.acquire();
  assert.deepEqual(await ambiguousBinding.service.bindSources(owner),{status:'STORE_UNAVAILABLE'});
  assert.deepEqual(await ambiguousBinding.service.bindSources(owner),{status:'REPLAY_BLOCKED'});
  ambiguousBinding.setReview(ambiguousPacket);
  assert.deepEqual(await ambiguousBinding.service.reviewSources(owner),{status:'DENIED'});
  assert.equal((await row(BINDING+ambiguousBinding.fixtureId)).packetDigest,ambiguousPacket.packetDigest);
  assert.ok(await row(SOURCE+ambiguousPacket.provider.reference));
  assert.ok(await row(ESPN+ambiguousPacket.espn.reference));
  await ambiguousBinding.assertEffects(['fixture','espn'],1,1);
  say('Ambiguous binding retained both originals and one binding without HTTP replay or review');

  const rejected=await scenario();
  const rejectedPacket=await rejected.acquire();
  assert.deepEqual(await rejected.service.bindSources(owner),{status:'STORED'});
  rejected.advance(1000);
  rejected.setReview(rejectedPacket,'APPROVE',[pairs[0],{...pairs[1],espnTeamId:'99'}]);
  assert.deepEqual(await rejected.service.reviewSources(owner),{status:'INVALID_PAIRS'});
  rejected.setReview(rejectedPacket,'APPROVE',[
   {...pairs[0],espnTeamId:pairs[1].espnTeamId},{...pairs[1],espnTeamId:pairs[0].espnTeamId}
  ]);
  assert.deepEqual(await rejected.service.reviewSources(owner),{status:'REVISION_CONFLICT'});
  assert.equal(await row(JOURNAL+rejected.fixtureId),undefined);
  rejected.setReview(rejectedPacket,'REJECT');
  assert.deepEqual(await rejected.service.reviewSources(owner),{status:'REJECTED',revision:1});
  const rejectedReview=await row(JOURNAL+rejected.fixtureId+'/events/000001');
  const refused=rejected.quoteApproval(rejectedReview,rejectedPacket);
  assert.deepEqual(await rejected.provision(refused),{status:'DENIED'});
  assert.equal(await row(PERMIT_ROOT+refused.intentId),undefined);
  await rejected.assertEffects(['fixture','espn'],1,1);
  say('Mismatched teams and swapped existing mappings fail; rejected review cannot issue, with 1/6 unchanged');

  const stale=await scenario();
  const stalePacket=await stale.acquire();
  const staleReview=await stale.approve(stalePacket);
  stale.advance(31*60000);
  const staleIntent=stale.quoteApproval(staleReview,stalePacket);
  assert.deepEqual(await stale.provision(staleIntent),{status:'DENIED'});
  assert.equal(await row(INTENT_ROOT+staleIntent.intentId),undefined);
  await stale.assertEffects(['fixture','espn'],1,1);
  say('Stale sources block provisioning and preserve 1/6 with no HTTP replay');

  const revoked=await scenario();
  const revokedPacket=await revoked.acquire();
  const approved=await revoked.approve(revokedPacket);
  const revokedIntent=revoked.quoteApproval(approved,revokedPacket);
  assert.deepEqual(await revoked.provision(revokedIntent),{status:'ISSUED'});
  revoked.advance(1000);
  revoked.setReview(revokedPacket,'REVOKE',null,1);
  assert.deepEqual(await revoked.service.reviewSources(owner),{status:'REVOKED',revision:2});
  assert.deepEqual(await revoked.collect(revokedIntent),{status:'DENIED'});
  assert.equal((await row(PERMIT_ROOT+revokedIntent.intentId)).claimedAtMs,null);
  await revoked.assertEffects(['fixture','espn'],1,1);
  say('Revoked review leaves issued permit unclaimed and 1/6 with no collection HTTP');

  const short=await scenario('',4);
  const shortPacket=await short.acquire();
  const shortReview=await short.approve(shortPacket);
  const shortIntent=short.quoteApproval(shortReview,shortPacket);
  assert.deepEqual(await short.provision(shortIntent),{status:'ISSUED'});
  assert.deepEqual(await short.collect(shortIntent),{status:'ATTEMPT_FAILED'});
  assert.notEqual((await row(PERMIT_ROOT+shortIntent.intentId)).claimedAtMs,null);
  assert.deepEqual(await short.collect(shortIntent),{status:'DENIED'});
  await short.assertEffects(['fixture','espn'],1,5);
  say('Two-slot collection denied at 5/6; consumed permit cannot replay and no catalogue or odds HTTP occurred');
  console.log('SOURCE_LIFECYCLE_EMULATOR_PASSED');
 }finally{
  try{
   if(owned.size){
    const refs=[...owned].map(path=>db.doc(path)),cleanup=db.batch();
    for(const ref of refs)cleanup.delete(ref);
    await cleanup.commit();
    assert.ok((await db.getAll(...refs)).every(snapshot=>!snapshot.exists));
    console.log('Synthetic document paths verified absent: '+refs.length+'/'+refs.length);
   }
  }finally{
   try{for(const uid of users)await auth.deleteUser(uid);console.log('Synthetic users cleaned: '+users.length+'/'+users.length);}
   finally{try{await db.terminate();}finally{await deleteApp(app);}}
  }
 }
}
main().catch(error=>{
 console.error('SOURCE_LIFECYCLE_EMULATOR_FAILED');
 if(error instanceof assert.AssertionError||quotaMode)console.error(error.message);
 process.exitCode=1;
});
