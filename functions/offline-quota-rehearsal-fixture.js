"use strict";
const {BUDGET_ID}=require("./offline-protected-quota");

// Single-process test double, deliberately separate from the simulated
// Firestore store. One counter for the provider, even across custody scopes.
function makeSimulatedQuotaAuthority({now=Date.now,maxIdentities=256}={}){
  let last=-1,day=null,reserved=0;
  const used=new Set();
  function observe(){
    const tick=now();
    if(!Number.isSafeInteger(tick)||tick<0||tick<last)return false;
    last=tick;
    const current=new Date(tick).toISOString().slice(0,10);
    if(current!==day){day=current;reserved=0;}
    return true;
  }
  function current(request){
    return observe()&&request.budgetId===BUDGET_ID&&request.utcDay===day;
  }
  const authority=Object.freeze({
    isCurrentDay:current,
    reserve(request){
      const {budgetId,attemptId,utcDay,amount,observedFloor}=request;
      if(!current(request)||typeof attemptId!=="string"||(amount!==1&&amount!==2)||
        !Number.isSafeInteger(observedFloor)||observedFloor<0||observedFloor>6)return null;
      reserved=Math.max(reserved,observedFloor);
      if(used.has(attemptId)||used.size>=maxIdentities||reserved+amount>6)return null;
      used.add(attemptId);
      reserved+=amount;
      return {budgetId,attemptId,utcDay,amount,reserved};
    }
  });
  return {authority,snapshot:()=>({utcDay:day,reserved,identities:used.size})};
}
module.exports={makeSimulatedQuotaAuthority};
