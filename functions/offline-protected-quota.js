"use strict";

// This server-side adapter requires one authenticated, linearizable provider
// authority across callers. Its daily accounting must survive Firestore restores.
const {
  BUDGET_PATH, readSharedReserved, makeOfflineSharedBudgetReservation,
  isOfflineSharedBudgetReceipt
}=require("./offline-identity-quota-firestore-reserve");
const BUDGET_ID="ODDSPAPI_DIAGNOSTIC_V1";
const LIMIT=6;
const pinned=new WeakMap();
const failed=()=>new Error("Protected OddsPapi budget unavailable.");
const amountValid=amount=>amount===1||amount===2;
const attemptValid=id=>typeof id==="string"&&/^[A-Za-z0-9:_-]{1,200}$/.test(id);
const instant=ms=>{
  if(!Number.isSafeInteger(ms)||ms<0)throw failed();
  const text=new Date(ms).toISOString();
  if(!/^\d{4}-/.test(text))throw failed();
  return text;
};

function makeOfflineQuotaAuthority({authority,timeoutMs=2000}={}){
  if(typeof authority?.reserve!=="function"||typeof authority.isCurrentDay!=="function"||
     !Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>10000)throw failed();
  const handle=Object.freeze({});
  pinned.set(handle,{reserve:authority.reserve.bind(authority),
    isCurrentDay:authority.isCurrentDay.bind(authority),timeoutMs});
  return handle;
}
const hasOfflineQuotaAuthority=handle=>pinned.has(handle);

async function bounded(call,input,ms){
  let timer;
  try{
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(failed()),ms);});
    return await Promise.race([Promise.resolve().then(()=>call(input)),timeout]);
  }finally{clearTimeout(timer);}
}

function matchesReceipt(receipt,request){
  const keys=["budgetId","attemptId","utcDay","amount","reserved"];
  return receipt!==null&&typeof receipt==="object"&&Object.getPrototypeOf(receipt)===Object.prototype&&
    Reflect.ownKeys(receipt).length===keys.length&&
    keys.every(key=>Object.hasOwn(Object.getOwnPropertyDescriptor(receipt,key)??{},"value"))&&
    keys.slice(0,4).every(key=>receipt[key]===request[key])&&
    Number.isSafeInteger(receipt.reserved)&&receipt.reserved>=request.observedFloor+request.amount&&
    receipt.reserved<=LIMIT;
}

// One trusted operation ID for the lifetime of an attempt. Confirmed slots
// are never compensated, including on ambiguous independent or Firestore ack.
function makeProtectedQuotaAttempt({quotaAuthority,attemptId,getFirestore,now=Date.now}={}){
  const service=pinned.get(quotaAuthority);
  if(!service||!attemptValid(attemptId)||typeof getFirestore!=="function"||typeof now!=="function")throw failed();
  const mirror=makeOfflineSharedBudgetReservation({getFirestore,now,mirrorIndependent:true});
  let started=false,authorized=false,day,latest,expires=Infinity,remainingDispatches=0;
  function requireCurrentClock(){
    const tick=now();
    if(instant(tick).slice(0,10)!==day||tick<latest||tick>=expires)throw failed();
    latest=tick;
    return Math.min(expires,Date.parse(day+"T00:00:00.000Z")+86400000)-tick;
  }

  async function reserve(amount,window){
    if(started||!amountValid(amount))throw failed();
    started=true;
    latest=now();
    day=instant(latest).slice(0,10);
    if(window!==undefined){
      const {claimedAtMs,expiresAtMs}=window;
      if(instant(claimedAtMs).slice(0,10)!==day||claimedAtMs>latest||
         !Number.isSafeInteger(expiresAtMs)||latest>=expiresAtMs)throw failed();
      expires=expiresAtMs;
    }
    const ref=getFirestore().doc(BUDGET_PATH);
    if(ref?.path!==BUDGET_PATH)throw failed();
    const snapshot=await ref.get();
    requireCurrentClock();
    const observedFloor=readSharedReserved(snapshot,day,latest);
    const request=Object.freeze({budgetId:BUDGET_ID,attemptId,utcDay:day,amount,observedFloor});
    // The authority atomically validates its own UTC day, rejects replay,
    // and applies max(authoritative count, observed Firestore floor)+amount.
    const receipt=await bounded(service.reserve,request,service.timeoutMs);
    if(!matchesReceipt(receipt,request))throw failed();
    requireCurrentClock();
    const accounted=await mirror(amount,{claimedAtMs:latest,
      expiresAtMs:Math.min(expires,Date.parse(day+"T00:00:00.000Z")+86400000)},receipt.reserved);
    if(!isOfflineSharedBudgetReceipt(accounted,amount,day))throw failed();
    requireCurrentClock();
    authorized=true;
    remainingDispatches=amount;
    return accounted;
  }

  async function checkDispatch(){
    if(!authorized)throw failed();
    requireCurrentClock();
    const current=await bounded(service.isCurrentDay,Object.freeze({budgetId:BUDGET_ID,utcDay:day}),service.timeoutMs);
    if(current!==true)throw failed();
    return requireCurrentClock();
  }
  function claimDispatch(){
    if(!authorized||remainingDispatches===0)throw failed();
    requireCurrentClock();
    remainingDispatches--;
  }
  return Object.freeze({reserve,checkDispatch,claimDispatch,remainingMs:requireCurrentClock});
}

module.exports={BUDGET_ID,makeOfflineQuotaAuthority,hasOfflineQuotaAuthority,makeProtectedQuotaAttempt};
