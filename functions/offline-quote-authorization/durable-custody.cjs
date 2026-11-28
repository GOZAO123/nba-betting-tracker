'use strict';

// Disconnected offline verification. The trusted constructor pins three
// independent public keys. Only its server-side callers can supply signers.
const {verify,createHash}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const INTENT_ROOT='_internal/oneQuoteCollection/issuanceIntents/';
const pins=new WeakMap();
const purposes=['SOURCE_BINDING','OPERATOR_INTENT','PERMIT_ISSUANCE'];
const fields=['schemaVersion','scopeId','purpose','body','signature'];
const INTENT_FIELDS=Object.freeze(['schemaVersion','intentId','fixtureId','scope','reviewRevision','reviewEventDigest',
 'sourcePacketDigest','approvedAtMs','intentExpiresAtMs','maxPermitLifetimeMs']);
const exact=(value,keys)=>value!==null&&typeof value==='object'&&
 Object.getPrototypeOf(value)===Object.prototype&&Reflect.ownKeys(value).length===keys.length&&
 keys.every(key=>Object.hasOwn(Object.getOwnPropertyDescriptor(value,key)??{},'value'));

function makeOfflineCustodyVerifier({scopeId,sourcePublicKey,operatorPublicKey,issuerPublicKey}={}){
 const keys=[sourcePublicKey,operatorPublicKey,issuerPublicKey];
 if(typeof scopeId!=='string'||!/^[A-Za-z0-9_-]{1,80}$/.test(scopeId)||
    keys.some(key=>key?.type!=='public'||key.asymmetricKeyType!=='ed25519')||
    new Set(keys.map(key=>key.export({format:'der',type:'spki'}).toString('hex'))).size!==keys.length)
  throw TypeError('Distinct trusted Ed25519 custody keys required');
 const verifier=Object.freeze({});
 pins.set(verifier,{scopeId,keys});
 return verifier;
}

function ordered(value,depth=0){
 if(depth>12)throw Error('Custody payload exceeds depth limit');
 if(value===null||typeof value==='string'||typeof value==='boolean'||
    (typeof value==='number'&&Number.isFinite(value)))return value;
 if(Array.isArray(value))return Array.from(value,item=>ordered(item,depth+1));
 if(value&&exact(value,Object.keys(value))){
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key],depth+1)]));
 }
 throw Error('Custody payload must be JSON data');
}

function signingBytes(scopeId,purpose,body){
 const bytes=Buffer.from(JSON.stringify(['NBA_OFFLINE_DURABLE_CUSTODY_V1',scopeId,purpose,ordered(body)]));
 if(bytes.length>32768)throw Error('Custody payload exceeds size limit');
 return bytes;
}

function readEnvelope(custody,purpose,envelope){
 try{
  const config=pins.get(custody),index=purposes.indexOf(purpose);
  if(!config||index<0||!exact(envelope,fields)||envelope.schemaVersion!==1||
     envelope.scopeId!==config.scopeId||envelope.purpose!==purpose||
     typeof envelope.signature!=='string'||!/^[A-Za-z0-9_-]{86}$/.test(envelope.signature))
   return null;
  const signature=Buffer.from(envelope.signature,'base64url');
  if(signature.toString('base64url')!==envelope.signature)return null;
  const bytes=signingBytes(config.scopeId,purpose,envelope.body);
  return verify(null,bytes,config.keys[index],signature)?structuredClone(envelope.body):null;
 }catch(_){return null;}
}

function signEnvelope(custody,purpose,body,sign){
 const scopeId=custodyScope(custody);
 if(scopeId===null||typeof sign!=='function')return null;
 const signature=sign(signingBytes(scopeId,purpose,body));
 if(!Buffer.isBuffer(signature)||signature.length!==64)return null;
 const envelope={schemaVersion:1,scopeId,purpose,body,signature:signature.toString('base64url')};
 return readEnvelope(custody,purpose,envelope)?envelope:null;
}

const custodyScope=verifier=>pins.get(verifier)?.scopeId??null;
const approvalBody=(intent,generation=null)=>({authorizationVersion:generation?3:2,sourceBindingVersion:3,
 provider:'ODDSPAPI_V4',bookmaker:'betano.pt',intent,...(generation?{generation}:{})});

function readApprovedCustodyIntent(custody,envelope,generation=null){
 const body=readEnvelope(custody,'OPERATOR_INTENT',envelope);
 return body&&isDeepStrictEqual(body,approvalBody(body.intent,generation))&&exact(body.intent,INTENT_FIELDS)?body.intent:null;
}

function issuanceBody(permitId,permit,approval){
 return {permitId,permit,approval};
}

function matchesDurableIssuance({custody,history,permitId,permit,scope,now,generation=null}){
 if(permit?.schemaVersion!==(generation?3:2)||permit.claimedAtMs!==null)return false;
 const issuance=readEnvelope(custody,'PERMIT_ISSUANCE',history);
 if(!issuance||!isDeepStrictEqual(issuance,issuanceBody(permitId,permit,issuance.approval)))return false;
 const intent=readApprovedCustodyIntent(custody,issuance.approval,generation);
 return !!intent&&intent.schemaVersion===1&&intent.intentId===permitId&&
  intent.fixtureId===permit.fixtureId&&intent.reviewRevision===permit.reviewRevision&&
  intent.reviewEventDigest===permit.reviewEventDigest&&intent.sourcePacketDigest===permit.sourcePacketDigest&&
  isDeepStrictEqual(intent.scope,scope)&&
  [intent.approvedAtMs,intent.intentExpiresAtMs,intent.maxPermitLifetimeMs].every(Number.isSafeInteger)&&
  intent.approvedAtMs>=0&&intent.approvedAtMs<=permit.issuedAtMs&&now<intent.intentExpiresAtMs&&
  permit.expiresAtMs<=intent.intentExpiresAtMs&&
  permit.expiresAtMs-permit.issuedAtMs<=intent.maxPermitLifetimeMs&&
  permit.expiresAtMs<=(Math.floor(permit.issuedAtMs/86400000)+1)*86400000;
}

// Only used after both signatures and exact permit/history equality pass.
function signedIssuanceDigest(history){
 return createHash('sha256').update(signingBytes(history.scopeId,history.purpose,history.body))
  .update(Buffer.from(history.signature,'base64url')).digest('hex');
}

module.exports={signedIssuanceDigest,INTENT_ROOT,INTENT_FIELDS,makeOfflineCustodyVerifier,custodyScope,signEnvelope,readEnvelope,
 approvalBody,readApprovedCustodyIntent,issuanceBody,matchesDurableIssuance};
