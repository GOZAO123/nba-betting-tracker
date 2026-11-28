'use strict';

// Server-side adapter contract. Its backing state must be independent of
// Firestore restores. A successful consume must be linearizable and unique
// by custody scope and permit ID, across generations and differing digests.
const fences=new WeakMap();
const id=value=>typeof value==='string'&&/^[A-Za-z0-9._:-]{1,120}$/.test(value);
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const positive=value=>Number.isSafeInteger(value)&&value>=1;

function makeRecoveryFence({scopeId,epoch,mappingScopeId,mappingRevision,mappingDigest,
 authority,timeoutMs=2000,requireProtectedQuota=false}={}){
 if(!id(scopeId)||!positive(epoch)||!id(mappingScopeId)||!positive(mappingRevision)||!digest(mappingDigest)||
    typeof requireProtectedQuota!=='boolean'||!positive(timeoutMs)||timeoutMs>10000||typeof authority?.isCurrent!=='function'||typeof authority.consume!=='function')
  throw TypeError('Trusted independent recovery authority configuration required');
 const fence=Object.freeze({});
 const generation=Object.freeze({authorizationVersion:3,scopeId,epoch,mappingScopeId,mappingRevision,mappingDigest,
  ...(requireProtectedQuota?{requireProtectedQuota:true}:{})});
 fences.set(fence,{generation,timeoutMs,check:authority.isCurrent.bind(authority),consume:authority.consume.bind(authority)});
 return fence;
}

const recoveryGeneration=fence=>fences.get(fence)?.generation??null;

async function confirmed(call,input,timeoutMs){
 let timer;
 try{
  const timeout=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),timeoutMs);});
  return await Promise.race([Promise.resolve().then(()=>call(input)),timeout])===true;
 }catch(_){return false;}
 finally{clearTimeout(timer);}
}

async function recoveryIsCurrent(fence){
 const state=fences.get(fence);
 return !!state&&confirmed(state.check,state.generation,state.timeoutMs);
}

async function consumeAuthorization(fence,{permitId,authorizationDigest}={}){
 const state=fences.get(fence);
 if(!state||typeof permitId!=='string'||!/^[a-f0-9]{32}$/.test(permitId)||!digest(authorizationDigest))return false;
 const attempt=Object.freeze({...state.generation,permitId,authorizationDigest});
 return confirmed(state.consume,attempt,state.timeoutMs);
}

function recoveryMatchesMapping(fence,selection){
 const generation=recoveryGeneration(fence);
 return !!generation&&selection?.inventoryScopeId===generation.mappingScopeId&&
  selection.inventoryRevision===generation.mappingRevision&&selection.inventoryDigest===generation.mappingDigest;
}

module.exports={makeRecoveryFence,recoveryGeneration,recoveryIsCurrent,consumeAuthorization,recoveryMatchesMapping};
