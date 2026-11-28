"use strict";

const {createHash}=require("node:crypto");
const {isDeepStrictEqual}=require("node:util");
const {makeOfflineFixtureReviewJournal}=require("./offline-fixtures-review-journal-firestore");
const {makeTransactionJournalReader}=require("./offline-quote-authorization/transaction-journal-reader.cjs");

const ROOT="_internal/teamReview/mappingInventoryHeads/";
const PROVIDERS="_internal/teamReview/globalProviderIds/";
const ESPN="_internal/teamReview/globalEspnIds/";
const ID=/^[1-9][0-9]{0,15}$/;
const FIXTURE=/^[A-Za-z0-9._:-]{1,120}$/;
const HASH=/^[a-f0-9]{64}$/;
const authorities=new WeakMap();
const validatedMappings=new WeakSet();
const exact=(row,keys)=>row!==null&&typeof row==="object"&&
  Object.getPrototypeOf(row)===Object.prototype&&Reflect.ownKeys(row).length===keys.length&&
  keys.every(key=>Object.hasOwn(Object.getOwnPropertyDescriptor(row,key)??{},"value"));
const safe=(value,pattern)=>typeof value==="string"&&pattern.test(value);
const validFixture=id=>safe(id,FIXTURE)&&id!=="."&&id!=="..";
const validTick=tick=>Number.isSafeInteger(tick)&&tick>=0;

function pinSet(values,valid,min,max){
  if(!Array.isArray(values)||values.length<min||values.length>max||
     !Array.from(values).every(valid)||new Set(values).size!==values.length)
    throw new TypeError("Invalid trusted inventory scope");
  return Object.freeze([...values].sort());
}

// Deployable code must obtain these pins from separately authenticated review
// custody. A request, data record or complete flag cannot supply an authority.
function makeTrustedMappingAuthority({
  scopeId,expectedProviderIds,expectedEspnIds,expectedFixtureIds,revision,digest,
  homeProviderParticipantId=null,expectedEventId=null
}={}){
  const providerIds=pinSet(expectedProviderIds,id=>safe(id,ID),2,30);
  const espnIds=pinSet(expectedEspnIds,id=>safe(id,ID),2,30);
  const fixtures=pinSet(expectedFixtureIds,validFixture,1,16);
  if(!validFixture(scopeId)||!Number.isSafeInteger(revision)||revision<1||
     !safe(digest,HASH)||providerIds.length!==espnIds.length||
     (homeProviderParticipantId!==null&&!providerIds.includes(homeProviderParticipantId))||
     (expectedEventId!==null&&!safe(expectedEventId,ID)))
    throw new TypeError("Invalid trusted mapping approval");
  const authority=Object.freeze({});
  authorities.set(authority,{scopeId,providerIds,espnIds,fixtures,revision,digest,
    homeProviderParticipantId,expectedEventId});
  return authority;
}

function digestMappingRevision(row){
  const encode=rows=>rows.map(pair=>[pair.providerParticipantId,pair.espnTeamId]);
  return createHash("sha256").update(JSON.stringify([
    "OFFLINE_TRUSTED_MAPPING_V2",row.scopeId,row.revision,row.validFromMs,row.expiresAtMs,
    row.fixtureIds,
    encode(row.forward),encode(row.reverse)
  ])).digest("hex");
}
const pairKeys=["providerParticipantId","espnTeamId"];
function validateRevision(row,pins,now){
  if(!exact(row,["schemaVersion","scopeId","revision","validFromMs","expiresAtMs","fixtureIds","forward","reverse","digest"])||
     row.schemaVersion!==2||row.scopeId!==pins.scopeId||row.revision!==pins.revision||
     !isDeepStrictEqual(row.fixtureIds,pins.fixtures)||
     row.digest!==pins.digest||!validTick(row.validFromMs)||!validTick(row.expiresAtMs)||
     row.validFromMs>now||now>=row.expiresAtMs)return null;
  for(const list of [row.forward,row.reverse]){
    if(!Array.isArray(list)||list.length!==pins.providerIds.length||
       !Array.from(list).every(pair=>exact(pair,pairKeys)&&safe(pair.providerParticipantId,ID)&&safe(pair.espnTeamId,ID)))
      return null;
  }
  if(!isDeepStrictEqual(row.forward.map(pair=>pair.providerParticipantId),pins.providerIds)||
     !isDeepStrictEqual(row.reverse.map(pair=>pair.espnTeamId),pins.espnIds)||
     row.digest!==digestMappingRevision(row))return null;
  const forward=new Map(row.forward.map(pair=>[pair.providerParticipantId,pair.espnTeamId]));
  if(!row.reverse.every(pair=>forward.get(pair.providerParticipantId)===pair.espnTeamId))return null;
  return forward;
}

const headMatches=(head,pins)=>exact(head,["schemaVersion","revision","digest"])&&
  head.schemaVersion===1&&head.revision===pins.revision&&head.digest===pins.digest;

function mappingRef(db,path){
  const ref=db.doc(path);
  if(ref?.path!==path)throw Error("Mapping reference mismatch");
  return ref;
}

// This operation is for trusted offline Admin custody. Retired revision
// markers are create-only and the active head changes in the same commit.
async function retireTrustedMapping({db,authority,replacement=null,now}){
  const active=authorities.get(authority),next=authorities.get(replacement);
  if(!active||typeof now!=="function"||
     (replacement!==null&&(!next||next.scopeId!==active.scopeId||next.revision<=active.revision)))return false;
  try{
    const head=mappingRef(db,ROOT+active.scopeId);
    const retired=mappingRef(db,head.path+"/retiredRevisions/"+active.revision);
    return await db.runTransaction(async tx=>{
      const [current,marker]=await Promise.all([tx.get(head),tx.get(retired)]);
      if(current?.exists!==true||!headMatches(current.data(),active)||marker?.exists!==false)return false;
      let replacementRow;
      if(next){
        const revision=mappingRef(db,head.path+"/revisions/"+next.revision);
        const retiredNext=mappingRef(db,head.path+"/retiredRevisions/"+next.revision);
        const [candidate,old]=await Promise.all([tx.get(revision),tx.get(retiredNext)]);
        if(candidate?.exists!==true||old?.exists!==false)return false;
        replacementRow=candidate.data();
      }
      const retiredAtMs=now();
      if(!validTick(retiredAtMs)||(next&&!validateRevision(replacementRow,next,retiredAtMs)))return false;
      tx.create(retired,{schemaVersion:1,revision:active.revision,digest:active.digest,retiredAtMs});
      if(next)tx.update(head,{schemaVersion:1,revision:next.revision,digest:next.digest});
      else tx.delete(head);
      return true;
    },{maxAttempts:5})===true;
  }catch(_){return false;}
}

async function readTrustedMapping({db,tx,authority,fixtureId,now}){
  const pins=authorities.get(authority);
  if(!pins||!pins.fixtures.includes(fixtureId)||!validTick(now))return null;
  async function read(path){
    const snapshot=await tx.get(mappingRef(db,path));
    if(typeof snapshot?.exists!=="boolean")throw Error("Invalid mapping snapshot");
    return snapshot.exists?snapshot.data():null;
  }
  const path=ROOT+pins.scopeId;
  const [head,retired]=await Promise.all([read(path),read(path+"/retiredRevisions/"+pins.revision)]);
  if(!headMatches(head,pins)||retired!==null)return null;
  const row=await read(path+"/revisions/"+pins.revision);
  const forward=validateRevision(row,pins,now);
  if(!forward)return null;

  // Compare both lookup directions with claims derived independently from
  // every pinned fixture's validated journal. Unreviewed fixtures have no claims.
  const history=makeTransactionJournalReader({db,makeOfflineFixtureReviewJournal,returnHistory:true});
  const claims=new Map(pins.providerIds.map(id=>[id,[]]));
  const histories=await Promise.all(pins.fixtures.map(id=>history(tx,id)));
  for(let i=0;i<histories.length;i++){
    const events=histories[i];
    if(!events||events.some((event,index)=>Date.parse(event.reviewedAt)>now||
      (index>0&&event.reviewedAt<=events[index-1].reviewedAt)))return null;
    if(events.length===0)continue;
    if(events.length===1&&events[0].action==="REJECT")continue;
    if(events[0].action!=="APPROVE"||events.length>2||
       (events.length===2&&events[1].action!=="REVOKE"))return null;
    if(events.length===2)continue;
    for(const pair of events[0].pairs){
      if(forward.get(pair.providerParticipantId)!==pair.espnTeamId)return null;
      claims.get(pair.providerParticipantId).push(pins.fixtures[i]);
    }
  }
  const consistent=await Promise.all([...forward].map(async ([providerParticipantId,espnTeamId])=>{
    const fixtureIds=claims.get(providerParticipantId);
    const expected=fixtureIds.length?{schemaVersion:1,providerParticipantId,espnTeamId,fixtureIds}:null;
    const records=await Promise.all([read(PROVIDERS+providerParticipantId),read(ESPN+espnTeamId)]);
    return records.every(record=>isDeepStrictEqual(record,expected));
  }));
  if(!consistent.every(Boolean))return null;
  const mapping=Object.freeze({
    fixtureId,scopeId:pins.scopeId,revision:pins.revision,digest:pins.digest,expiresAtMs:row.expiresAtMs,
    homeProviderParticipantId:pins.homeProviderParticipantId,expectedEventId:pins.expectedEventId,
    espnIdFor:id=>forward.get(id)
  });
  validatedMappings.add(mapping);
  return mapping;
}

const hasTrustedMappingAuthority=authority=>authorities.has(authority);
const pairsMatchMapping=(pairs,mapping)=>
  pairs.every(pair=>mapping.espnIdFor(pair.providerParticipantId)===pair.espnTeamId);
module.exports={makeTrustedMappingAuthority,hasTrustedMappingAuthority,digestMappingRevision,
  readTrustedMapping,retireTrustedMapping,pairsMatchMapping,isValidatedMapping:mapping=>validatedMappings.has(mapping)};
