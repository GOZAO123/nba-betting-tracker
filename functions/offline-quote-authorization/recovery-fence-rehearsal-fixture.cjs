'use strict';

const {isDeepStrictEqual}=require('node:util');

// Offline simulation only. One live object is the independently retained
// state for a scope in the rehearsal. A process loss or reset loses it.
function makeSimulatedRecoveryAuthority(initial,{maxConsumptions=64}={}){
 let active=Object.freeze({...initial});
 const consumed=new Map();
 const authority=Object.freeze({
  isCurrent(generation){return isDeepStrictEqual(generation,active);},
  consume(attempt){
   const {permitId,authorizationDigest,...generation}=attempt;
   if(!isDeepStrictEqual(generation,active)||consumed.has(permitId)||consumed.size>=maxConsumptions)return false;
   consumed.set(permitId,authorizationDigest);
   return true;
  }
 });
 return {
  authority,
  current:()=>active,
  has:permitId=>consumed.has(permitId),
  advance(next){
   if(next.authorizationVersion!==active.authorizationVersion||next.scopeId!==active.scopeId||
      !Number.isSafeInteger(next.epoch)||next.epoch<=active.epoch||next.mappingScopeId!==active.mappingScopeId||
      next.mappingRevision<active.mappingRevision||
      (next.mappingRevision===active.mappingRevision&&next.mappingDigest!==active.mappingDigest))
    throw Error('Recovery generation must advance with a current mapping pin');
   active=Object.freeze({...next});
  }
 };
}

module.exports={makeSimulatedRecoveryAuthority};
