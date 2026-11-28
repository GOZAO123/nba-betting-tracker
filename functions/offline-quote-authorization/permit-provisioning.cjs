'use strict';

// Trusted offline operation. No callable, quota, credentials or transport.
const {makeScopeBoundApprovalSchema,PERMIT_ROOT,isApprovalId}=require('./scope-bound-approval.cjs');
const {checkedReviewDb,isReviewFixtureId,makeVerifiedReviewLoader}=require('./verified-review-loader.cjs');

const {INTENT_ROOT,INTENT_FIELDS,custodyScope,readApprovedCustodyIntent,signEnvelope,issuanceBody}=require('./durable-custody.cjs');
const {recoveryGeneration,recoveryIsCurrent}=require('./recovery-fence.cjs');
const DENIED=Object.freeze({status:'DENIED'});
const ISSUED=Object.freeze({status:'ISSUED'});
const DAY_MS=86400000;
const MAX_LIFETIME_MS=900000;
const LAST_SUPPORTED_MS=Date.parse('9999-12-31T23:59:59.999Z');
const SCOPE_FIELDS=['participant1Id','participant2Id','startTime','playerName','family','line'];
const isTime=value=>Number.isSafeInteger(value)&&value>=0&&value<=LAST_SUPPORTED_MS;
const isDigest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);

function exactData(record,fields){
 return record!==null&&typeof record==='object'&&Object.getPrototypeOf(record)===Object.prototype&&
  Reflect.ownKeys(record).length===fields.length&&
  fields.every(key=>Object.hasOwn(Object.getOwnPropertyDescriptor(record,key)??{},'value'));
}

function snapshotIntent(value,normalize){
 if(!exactData(value,INTENT_FIELDS))return null;
 const intent={...value};
 if(intent.schemaVersion!==1||!isApprovalId(intent.intentId)||!isReviewFixtureId(intent.fixtureId)||
    !Number.isSafeInteger(intent.reviewRevision)||intent.reviewRevision<1||intent.reviewRevision>32||
    !isDigest(intent.reviewEventDigest)||!isDigest(intent.sourcePacketDigest)||
    !isTime(intent.approvedAtMs)||!isTime(intent.intentExpiresAtMs)||
    intent.approvedAtMs>=intent.intentExpiresAtMs||
    !Number.isSafeInteger(intent.maxPermitLifetimeMs)||intent.maxPermitLifetimeMs<1||
    !exactData(intent.scope,SCOPE_FIELDS)||
    !SCOPE_FIELDS.every(key=>['string','number'].includes(typeof intent.scope[key])))return null;
 intent.scope=Object.freeze({...intent.scope});
 return normalize(intent.scope)?Object.freeze(intent):null;
}

function makeScopeBoundPermitProvisioner(config={}){
 if(config.enabled!==true)return async()=>DENIED;
 const {ownerUid,db,readApprovedIntent,normalizeOfflineQuoteScope,
  makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,signIssuance,recoveryFence,now=Date.now}=config;
 if(typeof ownerUid!=='string'||!ownerUid||typeof readApprovedIntent!=='function'||typeof now!=='function')
  throw new TypeError('Trusted operator and owner configuration required');
 const durable=durableCustody!==undefined;
 if((durable&&(custodyScope(durableCustody)===null||mappingAuthority===undefined||typeof signIssuance!=='function'))||
    (!durable&&signIssuance!==undefined))throw TypeError('Trusted durable issuer and mapping required');
 const fenced=recoveryFence!==undefined;
 const generation=recoveryGeneration(recoveryFence);
 const checkedDb=checkedReviewDb(db);
 const schema=makeScopeBoundApprovalSchema(normalizeOfflineQuoteScope,fenced?3:durable?2:1);
 const loadReview=makeVerifiedReviewLoader({db:checkedDb,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence});

 let lastObserved=-1;
 function readClock(){
  const clock=now();
  if(!isTime(clock)||clock<lastObserved)throw Error('Invalid issuance clock');
  lastObserved=clock;
  return clock;
 }

 return async function provision(request){
  try{
   if(request?.auth?.uid!==ownerUid||request.auth.token?.email_verified!==true||
      !exactData(request.data,[]))return DENIED;
   if(fenced&&(!durable||generation?.scopeId!==custodyScope(durableCustody)))return DENIED;
   const utcEnd=(Math.floor(readClock()/DAY_MS)+1)*DAY_MS;
   function tick(){
    const clock=readClock();
    if(clock>=utcEnd)throw Error('Invalid issuance clock');
    return clock;
   }

   // Trusted operator supplies all fields and a stable ID. No browser data or
   // identity object is forwarded to the operator boundary.
   const approved=await readApprovedIntent();
   const approval=durable?structuredClone(approved):null;
   const intent=snapshotIntent(durable?readApprovedCustodyIntent(durableCustody,approval,generation):approved,normalizeOfflineQuoteScope);
   if(!intent)return DENIED;
   function intentIsCurrent(at){
    return intent.approvedAtMs<=at&&at<intent.intentExpiresAtMs;
   }
   if(!intentIsCurrent(tick())||(fenced&&!await recoveryIsCurrent(recoveryFence)))return DENIED;

   // A one-to-one key makes collisions fail closed. The separate history row
   // prevents reissuing an intent even if the permit is removed out of band.
   const permitRef=checkedDb.doc(PERMIT_ROOT+intent.intentId);
   const historyRef=checkedDb.doc(INTENT_ROOT+intent.intentId);
   let prepared;
   const acknowledgement=await checkedDb.runTransaction(async tx=>{
    prepared=undefined;
    if(!intentIsCurrent(tick()))return null;
    const history=await tx.get(historyRef);
    if(history?.exists!==false)return null;
    const priorPermit=await tx.get(permitRef);
    if(priorPermit?.exists!==false)return null;
    const review=await loadReview(tx,intent.fixtureId,tick);
    if(!review||review.reviewRevision!==intent.reviewRevision||
       review.reviewEventDigest!==intent.reviewEventDigest||
       review.sourcePacketDigest!==intent.sourcePacketDigest)return null;

    const issuedAtMs=tick();
    if(!intentIsCurrent(issuedAtMs))return null;
    const expiresAtMs=Math.min(
     issuedAtMs+Math.min(MAX_LIFETIME_MS,intent.maxPermitLifetimeMs),
     intent.intentExpiresAtMs,review.validUntilMs,utcEnd
    );
    const permit=schema.create(intent.scope,review,issuedAtMs,expiresAtMs);
    if(!permit)return null;
    const historyRecord=durable?signEnvelope(durableCustody,'PERMIT_ISSUANCE',
     issuanceBody(intent.intentId,permit,approval),signIssuance):{
     schemaVersion:1,scopeDigest:permit.scopeDigest,issuedAtMs,expiresAtMs
    };
    if(!historyRecord||(durable&&tick()>=expiresAtMs))return null;
    tx.create(permitRef,permit);
    tx.create(historyRef,historyRecord);
    prepared=permit;
    return permit;
   });

   if(!prepared||acknowledgement!==prepared||(fenced&&!await recoveryIsCurrent(recoveryFence))||
      tick()>=prepared.expiresAtMs)return DENIED;
   return ISSUED;
  }catch{
   // No application retry or reconciliation write after an uncertain commit.
   return DENIED;
  }
 };
}

module.exports={INTENT_ROOT,makeScopeBoundPermitProvisioner};
