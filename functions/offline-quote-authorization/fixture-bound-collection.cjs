'use strict';
// Disconnected rehearsal. No SDK, transport, secret access or production export.
const {makeFixtureBoundAuthorization}=require('./fixture-bound-authorization.cjs');
const {makeOfflineSharedBudgetReservation,isOfflineSharedBudgetReceipt}=require('../offline-identity-quota-firestore-reserve.js');
const {recoveryIsCurrent,recoveryGeneration}=require('./recovery-fence.cjs');
const {makeProtectedQuotaAttempt,hasOfflineQuotaAuthority}=require('../offline-protected-quota');
const {custodyScope}=require('./durable-custody.cjs');
const fields=['participant1Id','participant2Id','startTime','playerName','family','line'];
function makeFixtureBoundCollection({enabled=false,expectedFixtureId,scope,normalizeOfflineQuoteScope,resolveOfflineQuoteSelection,makeOfflineLinkedQuoteCollector,db,ownerUid,approvalId,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence,quotaAuthority,requireProtectedQuota=false,now=Date.now,fetchCatalogue,fetchOdds,readPrivateEvidence,waitBetweenRequests=async()=>{}}={}){
 const denied=()=>Object.freeze({status:'DENIED'});
 if(enabled!==true)return async()=>denied();
 if(!scope||Object.getPrototypeOf(scope)!==Object.prototype||Reflect.ownKeys(scope).length!==fields.length||!fields.every(k=>Object.hasOwn(scope,k)&&Object.hasOwn(Object.getOwnPropertyDescriptor(scope,k),'value')&&['string','number'].includes(typeof scope[k])))throw TypeError('Invalid scope');
 const pinned=Object.freeze({...scope});
 if([normalizeOfflineQuoteScope,resolveOfflineQuoteSelection,makeOfflineLinkedQuoteCollector,fetchCatalogue,fetchOdds,readPrivateEvidence,waitBetweenRequests].some(f=>typeof f!=='function'))throw TypeError('Trusted dependencies required');
 const normalized=normalizeOfflineQuoteScope(pinned);
 if(!normalized)throw TypeError('Invalid scope');
 const authorize=makeFixtureBoundAuthorization({enabled:true,expectedFixtureId,scope:pinned,normalizeOfflineQuoteScope,db,ownerUid,approvalId,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,mappingAuthority,durableCustody,recoveryFence,now,includeClaimWindow:true});
 const protectedMode=requireProtectedQuota||recoveryGeneration(recoveryFence)?.requireProtectedQuota===true||quotaAuthority!==undefined;
 if(typeof requireProtectedQuota!=='boolean'||(protectedMode&&!hasOfflineQuotaAuthority(quotaAuthority)))return async()=>denied();
 const reserve=makeOfflineSharedBudgetReservation({getFirestore:()=>db,now});
 return async request=>{
  const claim=await authorize(request);
  if(claim.status!=='CLAIMED')return denied();
  // The actual collector must reserve before accessing either injected fetch.
  // A fresh instance is created only AFTER successful commit; no replay/retry.
  let reservationStarted=false,reserved=false,catalogue=null,catUsed=false,oddsUsed=false;
  try {
   const protectedAttempt=protectedMode?makeProtectedQuotaAttempt({quotaAuthority,
    attemptId:'quote:'+(custodyScope(durableCustody)??'legacy')+':'+approvalId,getFirestore:()=>db,now}):null;
   const day=new Date(claim.window.claimedAtMs).toISOString().slice(0,10);
   const utcEnd=Date.parse(day+'T00:00:00.000Z')+86400000;
   const deadline=Math.min(claim.window.expiresAtMs,utcEnd);
   let latestTick=claim.window.claimedAtMs;
   function requireLiveClaim(){
    const tick=now();
    if(!Number.isSafeInteger(tick)||tick<latestTick||tick>=deadline)throw Error('Collection window closed');
    latestTick=tick;
    return deadline-tick;
   }
   async function requireCurrentClaim(){
    requireLiveClaim();
    if(recoveryFence!==undefined&&!await recoveryIsCurrent(recoveryFence))throw Error('Recovery generation fenced');
    return requireLiveClaim();
   }
   async function requireDispatch(){
    await requireCurrentClaim();
    if(protectedAttempt)await protectedAttempt.checkDispatch();
    return requireLiveClaim();
   }
   async function runTransport(fetch){
    if(recoveryFence===undefined&&!protectedAttempt)return fetch(requireLiveClaim);
    await requireDispatch();
    return fetch(requireLiveClaim,requireDispatch,protectedAttempt?.claimDispatch);
   }
   const collector=makeOfflineLinkedQuoteCollector({enabled:true,ownerUid,db,now,trustedQuoteScope:pinned,readPrivateEvidence,waitBetweenRequests,
    async reserve(n){
     if(reservationStarted||n!==2)throw Error('Unexpected reservation');
     reservationStarted=true;
     if(recoveryFence!==undefined)await requireCurrentClaim();
     else requireLiveClaim();
     const receipt=await (protectedAttempt?.reserve??reserve)(n,claim.window);
     if(!isOfflineSharedBudgetReceipt(receipt,n,day))throw Error('Quota receipt unavailable');
     requireLiveClaim();
     reserved=true;
    },
    async fetchCatalogue(){if(!reserved||catUsed)throw Error('Catalogue unavailable');requireLiveClaim();catUsed=true;catalogue=structuredClone(await runTransport(fetchCatalogue));return structuredClone(catalogue);},
    async fetchOdds(){if(!reserved||!catalogue||oddsUsed)throw Error('League unavailable');requireLiveClaim();oddsUsed=true;const odds=structuredClone(await runTransport(fetchOdds));const selection=resolveOfflineQuoteSelection(normalized,catalogue,odds);if(!selection||selection.fixtureId!==expectedFixtureId)throw Error('Authorized fixture/selection unavailable');return odds;}
   });
   const result=await collector({auth:{uid:ownerUid,token:{email_verified:true}},data:{}});
   return Object.freeze({status:result==='LINKED_UNREVIEWED'?'LINKED_UNREVIEWED':'UNLINKED'});
  }catch{return Object.freeze({status:'ATTEMPT_FAILED'});}
 };
}
module.exports={makeFixtureBoundCollection};
