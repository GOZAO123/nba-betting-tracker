'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {PROJECT,AUTH,assertDemoEnvironment,assertEmulatorsRunning}=require('./environment.cjs');
assertDemoEnvironment();
const {makeOfflineSourceAcquisition}=require('../../offline-source-acquisition');
const {makeScopeBoundPermitProvisioner,INTENT_ROOT}=require('../permit-provisioning.cjs');
const {PERMIT_ROOT}=require('../scope-bound-approval.cjs');
const {makeOfflineFixedTransportCollection}=require('../fixed-transport-collection.cjs');
const {makeOfflineLinkedQuoteCollector}=require('../../offline-one-quote-approval');
const {normalizeOfflineQuoteScope,resolveOfflineQuoteSelection}=require('../../provider-player-quote-snapshot');
const {makeOfflineFixtureReviewJournal}=require('../../offline-fixtures-review-journal-firestore');
const {makeOfflineFixtureEspnReviewPacket:makePacket}=require('../../offline-fixture-espn-review-packet');
const {sanitizeOfflineEspnScoreboard:sanitizeScoreboard}=require('../../offline-espn-scoreboard-custody');
const {BUDGET_PATH}=require('../../offline-identity-quota-firestore-reserve');
const {fixture,catalog}=require('../../one-quote-rehearsal-fixtures');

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

async function main(){
 await assertEmulatorsRunning();
 const {initializeApp,deleteApp}=require('firebase-admin/app');
 const {getAuth}=require('firebase-admin/auth');
 const {getFirestore}=require('firebase-admin/firestore');
 const app=initializeApp({projectId:PROJECT});
 const auth=getAuth(app),db=getFirestore(app);
 const owned=new Set(),users=[];
 const budget=db.doc(BUDGET_PATH);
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
  const decoded=await auth.verifyIdToken((await login.json()).idToken);
  assert.equal(decoded.uid,uid);assert.equal(decoded.aud,PROJECT);assert.equal(decoded.email_verified,true);
  const owner={auth:{uid,token:{email_verified:true}},data:{}};
  await budget.create(counter(0));
  owned.add(BUDGET_PATH);

  async function scenario(mode='',initial=0){
   await budget.set(counter(initial));
   const fixtureId='synthetic-source-'+id(),approvalId=id(),approvalPath=APPROVAL+approvalId;
   await db.doc(approvalPath).create({issuedAtMs:NOW-1000,expiresAtMs:mode==='expired'?NOW:NOW+60000,claimedAtMs:null});
   owned.add(approvalPath);
   const created=new Set(),http=[];
   let keys=0,clock=NOW,bindingApproval=null,reviewApproval=null,tamperBeforeTx=null;
   const providerFixture={
    fixtureId,sportId:11,tournamentId:132,statusId:0,hasOdds:true,startTime:iso(START),
    updatedAt:iso(NOW-60000),participant1Id:'5001',participant2Id:'5002',
    participant1Name:'Synthetic Provider One',participant2Name:'Synthetic Provider Two'
   };
   const alternative=scoreboardEvent('401987655',START+7200000,['91','92']);
   const espnPayload={events:[scoreboardEvent(),alternative]};
   const quoteFixture={...fixture(),fixtureId,startTime:iso(START)};
   for(const outcome of Object.values(quoteFixture.bookmakerOdds['betano.pt'].markets['91001'].outcomes))
    for(const player of Object.values(outcome.players))player.changedAt=iso(NOW-120000);
   const guarded={
    doc:path=>db.doc(path),getAll:(...refs)=>db.getAll(...refs),
    async runTransaction(work,options){
     if(tamperBeforeTx){const mutate=tamperBeforeTx;tamperBeforeTx=null;await mutate();}
     let writes;
     const result=await db.runTransaction(async tx=>{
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
      writes=pending;
      return output;
     },options);
     for(const [kind,path] of writes){
      if(kind==='create'){owned.add(path);created.add(path);}
      if(kind==='set'&&(path.startsWith(PROVIDER_REG)||path.startsWith(ESPN_REG)))owned.add(path);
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
    enabled:true,db:guarded,ownerUid:uid,discoveryApprovalId:approvalId,fixtureId,fixtureStartMs:START,now:()=>clock,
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
   const service=makeOfflineSourceAcquisition(config);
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
   function provision(decision){
    return makeScopeBoundPermitProvisioner({
     enabled:true,ownerUid:uid,db:guarded,now:()=>clock,normalizeOfflineQuoteScope,
     makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,readApprovedIntent:async()=>decision
    })(owner);
   }
   function collect(decision){
    return makeOfflineFixedTransportCollection({
     enabled:true,db:guarded,ownerUid:uid,approvalId:decision.intentId,
     expectedFixtureId:fixtureId,scope:decision.scope,now:()=>clock,
     normalizeOfflineQuoteScope,resolveOfflineQuoteSelection,makeOfflineFixtureReviewJournal,
     makePacket,sanitizeScoreboard,makeOfflineLinkedQuoteCollector,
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
     }
    })(owner);
   }
   return {service,config,assertEffects,acquire,approve,setReview,quoteApproval,provision,collect,created,fixtureId,
    providerFixture,espnPayload,quoteFixture,approvalPath,
    changeApproval:change=>{bindingApproval={...bindingApproval,...change};},
    tamperBeforeBinding:work=>{tamperBeforeTx=work;},
    advance:ms=>{clock+=ms;}
   };
  }

  const good=await scenario();
  assert.deepEqual(await good.service.discoverProvider({...owner,data:{fixtureId:'browser-override'}}),{status:'DENIED'});
  assert.deepEqual(await good.service.discoverProvider({...owner,auth:{...owner.auth,uid:'synthetic-other'}}),{status:'DENIED'});
  assert.deepEqual(await good.service.captureEspn({...owner,auth:{...owner.auth,token:{email_verified:false}}}),{status:'DENIED'});
  assert.equal((await row(good.approvalPath)).claimedAtMs,null);
  await good.assertEffects([],0,0);
  say('Unauthorized discovery, acquisition and browser overrides leave quota 0/6 and no HTTP');

  const packet=await good.acquire();
  const pPath=SOURCE+packet.provider.reference,ePath=ESPN+packet.espn.reference;
  const provider=await row(pPath),espn=await row(ePath);
  assert.equal(provider.capturedAt,iso(NOW));
  assert.equal(provider.digest,packet.provider.snapshotDigest);
  assert.equal(provider.records[0].participant1Name,good.providerFixture.participant1Name);
  assert.equal(espn.capturedAt,iso(NOW));
  assert.equal(espn.scoreboard.events[0].competitions[0].competitors[0].team.id,'13');
  assert.equal(espn.scoreboard.events.length,good.espnPayload.events.length);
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
  good.changeApproval({providerReference:packet.provider.reference});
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

  const review=await good.approve(packet);
  const binding=await row(BINDING+good.fixtureId);
  assert.deepEqual(binding,{
   schemaVersion:1,fixtureId:good.fixtureId,providerReference:packet.provider.reference,espnReference:packet.espn.reference,
   providerDigest:packet.provider.snapshotDigest,espnDigest:packet.espn.digest,packetDigest:packet.packetDigest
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
  assert.deepEqual(await good.provision(intent),{status:'ISSUED'});
  const permit=await row(PERMIT_ROOT+intent.intentId);
  assert.deepEqual(await row(INTENT_ROOT+intent.intentId),{
   schemaVersion:1,scopeDigest:permit.scopeDigest,issuedAtMs:permit.issuedAtMs,expiresAtMs:permit.expiresAtMs
  });
  assert.equal(permit.claimedAtMs,null);
  assert.equal(permit.sourcePacketDigest,binding.packetDigest);
  assert.deepEqual(await good.provision(intent),{status:'DENIED'});
  await good.assertEffects(['fixture','espn'],1,1);
  assert.deepEqual(await good.collect(intent),{status:'LINKED_UNREVIEWED'});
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
 if(error instanceof assert.AssertionError)console.error(error.message);
 process.exitCode=1;
});
