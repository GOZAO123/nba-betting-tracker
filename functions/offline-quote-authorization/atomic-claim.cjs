'use strict';
// Disconnected transaction adapter. Trusted review loader MUST read and validate
// all required evidence using the supplied transaction. No production wiring.
const {PERMIT_ROOT,isApprovalId,makeScopeBoundApprovalSchema}=require('./scope-bound-approval.cjs');
const {INTENT_ROOT,matchesDurableIssuance,signedIssuanceDigest,custodyScope}=require('./durable-custody.cjs');
const {recoveryGeneration,recoveryIsCurrent,consumeAuthorization}=require('./recovery-fence.cjs');
const fields=['participant1Id','participant2Id','startTime','playerName','family','line'];
function makeAtomicClaim({enabled=false,ownerUid,approvalId,scope,normalizeOfflineQuoteScope,db,loadVerifiedReviewInTransaction,now=Date.now,includeClaimWindow=false,durableCustody,recoveryFence}={}) {
 const deny=()=>Object.freeze({status:'DENIED'});
 if(enabled!==true)return async()=>deny();
 if(typeof ownerUid!=='string'||!ownerUid||!isApprovalId(approvalId)||typeof db?.doc!=='function'||typeof db?.runTransaction!=='function'||typeof loadVerifiedReviewInTransaction!=='function'||typeof now!=='function')throw TypeError('Invalid trusted configuration');
 if(!scope||Object.getPrototypeOf(scope)!==Object.prototype||Reflect.ownKeys(scope).length!==fields.length||!fields.every(k=>Object.hasOwn(scope,k)&&Object.hasOwn(Object.getOwnPropertyDescriptor(scope,k),'value')&&['string','number'].includes(typeof scope[k])))throw TypeError('Invalid scope');
 const pinned=Object.freeze({...scope});
 const durable=durableCustody!==undefined;
 const fenced=recoveryFence!==undefined;
 const generation=recoveryGeneration(recoveryFence);
 const schema=makeScopeBoundApprovalSchema(normalizeOfflineQuoteScope,fenced?3:durable?2:1);
 if(!normalizeOfflineQuoteScope(pinned))throw TypeError('Invalid scope');
 return async request=>{
  try {
   if(request?.auth?.uid!==ownerUid||request.auth.token?.email_verified!==true||!request.data||Object.getPrototypeOf(request.data)!==Object.prototype||Reflect.ownKeys(request.data).length!==0)return deny();
   if(fenced&&(!durable||generation?.scopeId!==custodyScope(durableCustody)))return deny();
   const ref=db.doc(PERMIT_ROOT+approvalId);
   async function readVerified(tx){
    const record=(await tx.get(ref)).data();
    if(!record||typeof record.fixtureId!=='string'||!/^[A-Za-z0-9._:-]{1,120}$/.test(record.fixtureId)||record.claimedAtMs!==null)return false;
    // The injected loader is not itself proof of genuine source origin or completeness.
    const review=await loadVerifiedReviewInTransaction(tx,record.fixtureId);
    const history=durable?(await tx.get(db.doc(INTENT_ROOT+approvalId))).data():null;
    const tick=now();
    if(!schema.matches(record,pinned,review,tick)||
       (durable&&!matchesDurableIssuance({custody:durableCustody,history,permitId:approvalId,permit:record,scope:pinned,now:tick,generation})))return false;
    return {record,tick,authorizationDigest:fenced?signedIssuanceDigest(history):null};
   }
   let consumedDigest;
   if(fenced){
    // No authority side effects in either Firestore callback. A confirmed
    // consumption is permanent even if the next transaction denies or fails.
    const candidate=await db.runTransaction(readVerified,{readOnly:true});
    if(!candidate||!await consumeAuthorization(recoveryFence,{permitId:approvalId,
       authorizationDigest:candidate.authorizationDigest}))return deny();
    consumedDigest=candidate.authorizationDigest;
    if(!await recoveryIsCurrent(recoveryFence))return deny();
   }
   let prepared;
   const result=await db.runTransaction(async tx=>{
    prepared=undefined;
    const candidate=await readVerified(tx);
    if(!candidate||(fenced&&candidate.authorizationDigest!==consumedDigest))return false;
    const {record,tick}=candidate;
    tx.update(ref,{claimedAtMs:tick});
    prepared=Object.freeze({claimedAtMs:tick,expiresAtMs:record.expiresAtMs});
    return prepared;
   });
   if(!prepared||result!==prepared||(fenced&&!await recoveryIsCurrent(recoveryFence)))return deny();
   const tick=now();
   if(!Number.isSafeInteger(tick)||tick<result.claimedAtMs||tick>=result.expiresAtMs)return deny();
   return Object.freeze(includeClaimWindow?{status:'CLAIMED',window:result}:{status:'CLAIMED'});
  } catch{return deny();}
 };
}
module.exports={makeAtomicClaim};
