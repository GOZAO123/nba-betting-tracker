'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {PROJECT,AUTH,FIRESTORE,assertDemoEnvironment,assertEmulatorsRunning}=require('./environment.cjs');
assertDemoEnvironment();

const {PERMIT_ROOT,makeScopeBoundApprovalSchema}=require('../scope-bound-approval.cjs');
const {INTENT_ROOT,makeScopeBoundPermitProvisioner}=require('../permit-provisioning.cjs');
const {makeOfflineFixedTransportCollection}=require('../fixed-transport-collection.cjs');
const {makeAuthorizationEvidenceFixture,NOW,iso,fixtureId,rootJ,ep,rp,event}=require('../authorization-test-fixture.cjs');
const {makeOfflineSourceBoundGloballyGuardedReviewJournal}=require('../../offline-fixtures-atomic-source-review-journal.js');
const {makeOfflineLinkedQuoteCollector}=require('../../offline-one-quote-approval.js');
const {resolveOfflineQuoteSelection}=require('../../provider-player-quote-snapshot.js');
const {BUDGET_PATH}=require('../../offline-identity-quota-firestore-reserve.js');
const {catalog,fixture}=require('../../one-quote-rehearsal-fixtures.js');

const DENIED={status:'DENIED'};
const ISSUED={status:'ISSUED'};
const TEAM=/^_internal\/teamEvidence\/providerSnapshots\/ODDSPAPI_MANUAL_[A-F0-9]{32}$/;
const QUOTE=/^_internal\/quoteEvidence\/providerObservations\/[a-f0-9]{64}$/;
const privateReceipt=path=>TEAM.test(path)||QUOTE.test(path);
const credential='SYNTHETIC_PROVISIONING_REHEARSAL_ONLY';
const newId=()=>randomUUID().replace(/-/g,'');

async function syntheticOwner(auth,users){
 const uid='permit-rehearsal-'+randomUUID();
 const email=uid+'@example.invalid';
 const password=randomUUID()+'-Synthetic!';
 await auth.createUser({uid,email,password,emailVerified:true});
 users.push(uid);
 const response=await fetch('http://'+AUTH+'/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake-emulator-key',{
  method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
  headers:{'Content-Type':'application/json'},body:JSON.stringify({email,password,returnSecureToken:true})
 });
 assert.equal(response.ok,true);
 const {idToken}=await response.json();
 const decoded=await auth.verifyIdToken(idToken);
 assert.equal(decoded.uid,uid);assert.equal(decoded.aud,PROJECT);assert.equal(decoded.email_verified,true);
 return {request:{auth:{uid:decoded.uid,token:{email_verified:decoded.email_verified}},data:{}},idToken};
}

async function main(){
 await assertEmulatorsRunning();
 const {initializeApp,deleteApp}=require('firebase-admin/app');
 const {getAuth}=require('firebase-admin/auth');
 const {getFirestore}=require('firebase-admin/firestore');
 const app=initializeApp({projectId:PROJECT});
 const auth=getAuth(app),db=getFirestore(app);
 const s=makeAuthorizationEvidenceFixture();
 const quota=db.doc(BUDGET_PATH);
 const users=[],ownedPaths=new Set(),receipts=new Set(),http=[];
 let credentialReads=0;
 let clock=NOW;
 const pass=message=>console.log('PASS: '+message);
 async function persisted(path){return (await db.doc(path).get()).data();}
 try{
  const {request,idToken}=await syntheticOwner(auth,users);
  const seed=db.batch();
  for(const [path,row] of s.docs)seed.create(db.doc(path),row);
  seed.create(quota,{utcDay:iso(0).slice(0,10),reserved:0,limit:6,lastReservedAt:iso(0)});
  await seed.commit();
  for(const path of [...s.docs.keys(),BUDGET_PATH])ownedPaths.add(path);

  async function intent(){
   const intentId=newId();
   const permitPath=PERMIT_ROOT+intentId,historyPath=INTENT_ROOT+intentId;
   const snapshots=await db.getAll(db.doc(permitPath),db.doc(historyPath));
   assert.ok(snapshots.every(snapshot=>!snapshot.exists),'Synthetic key collision');
   ownedPaths.add(permitPath);ownedPaths.add(historyPath);
   return {
    intentId,permitPath,historyPath,
    decision:{
     schemaVersion:1,intentId,fixtureId,scope:{...s.scope},
     reviewRevision:s.review.reviewRevision,reviewEventDigest:s.review.reviewEventDigest,
     sourcePacketDigest:s.review.sourcePacketDigest,approvedAtMs:NOW-5000,
     intentExpiresAtMs:NOW+180000,maxPermitLifetimeMs:60000
    }
   };
  }

  function provision(record,mode){
   const {permitPath,historyPath}=record;
   const reads=new Set([...s.docs.keys(),permitPath,historyPath]);
   const issueDb={
    doc(path){assert.ok(reads.has(path),'Unexpected issuance path');return db.doc(path);},
    async runTransaction(work){
     const result=await db.runTransaction(async tx=>{
      const created=[];
      const proposed=await work({
       get(ref){assert.ok(reads.has(ref.path));return tx.get(ref);},
       create(ref,row){
        assert.ok(ref.path===permitPath||ref.path===historyPath);
        created.push(ref.path);tx.create(ref,row);
       }
      });
      if(created.length){
       assert.deepEqual(created,[permitPath,historyPath]);
       if(mode==='abort')throw Error('Synthetic pre-commit abort');
      }
      return proposed;
     });
     if(result&&mode==='lost')throw Error('Synthetic lost acknowledgement');
     return result;
    }
   };
   return makeScopeBoundPermitProvisioner({
    ...s.config,enabled:true,db:issueDb,ownerUid:request.auth.uid,
    now:()=>clock,readApprovedIntent:async()=>record.decision
   });
  }

  async function verifyRecords(record){
   const permit=await persisted(record.permitPath);
   const schema=makeScopeBoundApprovalSchema(s.config.normalizeOfflineQuoteScope);
   assert.deepEqual(permit,schema.create(s.scope,s.review,NOW,NOW+60000));
   const history=await persisted(record.historyPath);
   assert.deepEqual(history,{
    schemaVersion:1,scopeDigest:permit.scopeDigest,issuedAtMs:NOW,expiresAtMs:NOW+60000
   });
   return {permit,history};
  }

  const odds=fixture();
  odds.fixtureId=fixtureId;odds.startTime=s.scope.startTime;
  for(const outcome of Object.values(odds.bookmakerOdds['betano.pt'].markets['91001'].outcomes))
   for(const player of Object.values(outcome.players)){
    player.playerName=s.scope.playerName;player.changedAt=iso(-120000);
   }

  function collection(record){
   const allowed=new Set([...s.docs.keys(),record.permitPath,BUDGET_PATH]);
   const readable=path=>allowed.has(path)||privateReceipt(path);
   const collectionDb={
    doc(path){assert.ok(readable(path),'Unexpected collector path');return db.doc(path);},
    async runTransaction(work,options){
     let committed=[];
     const result=await db.runTransaction(async tx=>{
      const created=[];
      const output=await work({
       get(ref){assert.ok(readable(ref.path));return tx.get(ref);},
       update(ref,patch){
        assert.equal(ref.path,record.permitPath);
        assert.deepEqual(Object.keys(patch),['claimedAtMs']);
        tx.update(ref,patch);
       },
       set(ref,row){assert.equal(ref.path,BUDGET_PATH);tx.set(ref,row);},
       create(ref,row){assert.ok(privateReceipt(ref.path));tx.create(ref,row);created.push(ref.path);}
      });
      committed=created;
      return output;
     },options);
     for(const path of committed){receipts.add(path);ownedPaths.add(path);}
     return result;
    }
   };
   return makeOfflineFixedTransportCollection({
    ...s.config,enabled:true,db:collectionDb,ownerUid:request.auth.uid,
    approvalId:record.intentId,expectedFixtureId:fixtureId,scope:s.scope,now:()=>clock,
    resolveOfflineQuoteSelection,makeOfflineLinkedQuoteCollector,
    async readPrivateEvidence(path){assert.ok(receipts.has(path));return persisted(path);},
    async getApiKey(){
     credentialReads++;
     assert.equal((await persisted(record.permitPath)).claimedAtMs,NOW);
     assert.equal((await quota.get()).data().reserved,2);
     return credential;
    },
    async fetchImpl(target,options){
     const url=new URL(target);
     http.push(url.pathname);
     const isCatalogue=url.pathname==='/v4/markets';
     assert.equal(url.origin,'https://api.oddspapi.io');
     assert.ok(isCatalogue||url.pathname==='/v4/odds-by-tournaments');
     assert.ok(url.searchParams.get('apiKey')===credential,'expected synthetic credential');
     assert.equal(options.redirect,'error');
     assert.equal((await quota.get()).data().reserved,2);
     return Response.json(isCatalogue?catalog():[odds]);
    }
   });
  }

  const first=await intent();
  const issue=provision(first);
  const outcomes=await Promise.all(Array.from({length:4},()=>issue(request)));
  assert.equal(outcomes.filter(result=>result.status==='ISSUED').length,1);
  assert.equal(outcomes.filter(result=>result.status==='DENIED').length,3);
  const original=await verifyRecords(first);
  assert.equal((await quota.get()).data().reserved,0);
  assert.equal(credentialReads,0);assert.deepEqual(http,[]);assert.equal(receipts.size,0);
  pass('Four concurrent issues produced one permit and immutable history with zero quota, credential or HTTP activity');

  const response=await fetch('http://'+FIRESTORE+'/v1/projects/'+PROJECT+'/databases/(default)/documents/'+first.historyPath,{
   headers:{Authorization:'Bearer '+idToken},redirect:'error',signal:AbortSignal.timeout(10000)
  });
  assert.equal(response.status,403);
  pass('A client with a verified synthetic token cannot read the actual issued history row');

  const collect=collection(first);
  const collected=await Promise.all(Array.from({length:4},()=>collect(request)));
  assert.equal(collected.filter(result=>result.status==='LINKED_UNREVIEWED').length,1);
  assert.equal(collected.filter(result=>result.status==='DENIED').length,3);
  assert.deepEqual(http,['/v4/markets','/v4/odds-by-tournaments']);
  assert.equal(credentialReads,2);assert.equal((await quota.get()).data().reserved,2);
  assert.equal(receipts.size,2);
  const quote=(await persisted([...receipts].find(path=>QUOTE.test(path)))).quote;
  for(const [side,id] of [['Over','92001'],['Under','92002']]){
   const source=odds.bookmakerOdds['betano.pt'].markets['91001'].outcomes[id].players['93001'];
   assert.equal(quote.outcomes[side].price,source.price);
   assert.equal(quote.outcomes[side].changedAt,source.changedAt);
  }
  for(const key of ['bookmakerVerified','espnPlayerVerified','captureAllowed'])assert.equal(quote[key],false);
  assert.deepEqual(await collect(request),DENIED);
  first.decision.scope.line=21.5;
  assert.deepEqual(await issue(request),DENIED);
  assert.deepEqual(await persisted(first.permitPath),{...original.permit,claimedAtMs:NOW});
  assert.deepEqual(await persisted(first.historyPath),original.history);
  assert.deepEqual(http,['/v4/markets','/v4/odds-by-tournaments']);
  pass('One claim linked two original private receipts after two HTTP attempts and two slots; replay cannot overwrite records');

  const aborted=await intent();
  assert.deepEqual(await provision(aborted,'abort')(request),DENIED);
  assert.equal(await persisted(aborted.permitPath),undefined);
  assert.equal(await persisted(aborted.historyPath),undefined);
  const lost=await intent();
  assert.deepEqual(await provision(lost,'lost')(request),DENIED);
  const ambiguous=await verifyRecords(lost);
  assert.deepEqual(await provision(lost)(request),DENIED);
  assert.deepEqual(await persisted(lost.permitPath),ambiguous.permit);
  assert.deepEqual(await persisted(lost.historyPath),ambiguous.history);
  pass('Actual transaction abort left no rows; a committed lost acknowledgement left one immutable pair');

  async function deniedAfterIssue(label,alter,restore=async()=>{}){
   const record=await intent();
   assert.deepEqual(await provision(record)(request),ISSUED,label);
   const saved=await verifyRecords(record);
   await alter();
   try{
    assert.deepEqual(await collection(record)(request),DENIED,label);
    assert.deepEqual(await persisted(record.permitPath),saved.permit);
    assert.deepEqual(await persisted(record.historyPath),saved.history);
    assert.equal((await quota.get()).data().reserved,2);
    assert.equal(credentialReads,2);assert.equal(http.length,2);assert.equal(receipts.size,2);
   }finally{await restore();}
   pass(label+' prevented claim, reservation and HTTP');
  }
  await deniedAfterIssue('Source evidence tampering',async()=>{
   await db.doc(ep).update({capturedAt:iso(-20000)});
  },async()=>{await db.doc(ep).set(s.docs.get(ep));});
  await deniedAfterIssue('Registry conflict',async()=>{
   await db.doc(rp[1]).update({espnTeamId:'99'});
  },async()=>{await db.doc(rp[1]).set(s.docs.get(rp[1]));});
  await deniedAfterIssue('Permit expiration',async()=>{clock=NOW+60000;},async()=>{clock=NOW;});
  await deniedAfterIssue('Committed review revocation',async()=>{
   const writer=makeOfflineSourceBoundGloballyGuardedReviewJournal({db});
   const {eventDigest,...base}=s.event;
   const revocation=event({...base,revision:2,action:'REVOKE',reviewedAt:iso(-1000),pairs:null});
   assert.equal(await writer.appendDecision({
    fixtureId,expectedRevision:1,packetDigest:s.event.packetDigest,event:revocation
   }),true);
   ownedPaths.add(rootJ+'/events/000002');
  });
  console.log('PERMIT_PROVISIONING_EMULATOR_PASSED');
 }finally{
  try{
   if(ownedPaths.size){
    const cleanup=db.batch();
    const refs=[...ownedPaths].map(path=>db.doc(path));
    for(const ref of refs)cleanup.delete(ref);
    await cleanup.commit();
    assert.ok((await db.getAll(...refs)).every(snapshot=>!snapshot.exists));
    console.log('Synthetic document paths verified absent: '+refs.length+'/'+refs.length);
   }
  }finally{
   try{
    for(const uid of users)await auth.deleteUser(uid);
    console.log('Synthetic users cleaned: '+users.length+'/'+users.length);
   }finally{try{await db.terminate();}finally{await deleteApp(app);}}
  }
 }
}

main().catch(error=>{
 console.error('PERMIT_PROVISIONING_EMULATOR_FAILED');
 if(error instanceof assert.AssertionError)console.error(error.message);
 process.exitCode=1;
});
