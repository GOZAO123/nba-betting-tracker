"use strict";

const {makeFeasibilityRunner}=require("./odds-feasibility");
const {makeOfflineFixedOriginOddsPapiTransport}=require("./manual-odds-fixed-transport");
const {hasOfflineQuotaAuthority,makeProtectedQuotaAttempt}=require("./offline-protected-quota");

// Existing cache and in-flight semantics remain inside the legacy runner.
// A trusted backend supplies a stable operation ID only when a miss reserves.
function makeProtectedLegacyFeasibility({enabled=false,ownerUid,quotaAuthority,getFirestore,
  readAttemptId,getApiKey,fetchImpl,now=Date.now,elapsedNow,makeSignal,checkCurrent}={}){
  const unavailable=()=>Object.assign(Error("Protected feasibility attempt unavailable."),{code:"unavailable"});
  if(enabled!==true||!hasOfflineQuotaAuthority(quotaAuthority))return async()=>{throw unavailable();};
  if([getFirestore,readAttemptId,getApiKey,fetchImpl,now].some(fn=>typeof fn!=="function")||
      (checkCurrent!==undefined&&typeof checkCurrent!=="function"))
    throw TypeError("Trusted feasibility adapters required.");
  let active;
  return makeFeasibilityRunner({ownerUid,now,
    async reserve(amount){
      try{
        if(amount!==1||active)throw unavailable();
        if(checkCurrent)await checkCurrent();
        const attemptId=await readAttemptId();
        if(typeof attemptId!=="string"||!attemptId)throw unavailable();
        const attempt=makeProtectedQuotaAttempt({quotaAuthority,
          attemptId:"legacy:feasibility:"+attemptId,getFirestore,now});
        const receipt=await attempt.reserve(amount);
        active=attempt;
        return receipt;
      }catch(_){throw unavailable();}
    },
    async fetchOdds(){
      const attempt=active;
      active=undefined;
      if(!attempt)throw unavailable();
      const transport=makeOfflineFixedOriginOddsPapiTransport({getApiKey,fetchImpl,elapsedNow,makeSignal,
        getRemainingMs:attempt.remainingMs,claimDispatch:attempt.claimDispatch,
        async checkCurrent(){
          if(checkCurrent)await checkCurrent();
          await attempt.checkDispatch();
        }
      });
      return transport.fetchOdds();
    }
  });
}
module.exports={makeProtectedLegacyFeasibility};
