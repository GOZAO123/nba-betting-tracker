"use strict";

const {isDeepStrictEqual}=require("node:util");
const {makeOfflineFixtureEspnReviewPacket}=require("./offline-fixture-espn-review-packet");
const {sanitizeOfflineEspnScoreboard}=require("./offline-espn-scoreboard-custody");
const {custodyScope,readEnvelope}=require("./offline-quote-authorization/durable-custody.cjs");
const {readTrustedMapping,pairsMatchMapping}=require("./offline-trusted-mapping-inventory");

async function loadSelectedEvidence({db,tx,authority,input,pairs=null,durableCustody}){
  const {fixtureId,now,espnScoreboard}=input;
  const scopeId=custodyScope(durableCustody);
  if(durableCustody!==undefined&&scopeId===null)return null;
  const normalized=sanitizeOfflineEspnScoreboard(espnScoreboard);
  if(!normalized||!isDeepStrictEqual(normalized,espnScoreboard))return null;
  const mapping=await readTrustedMapping({db,tx,authority,fixtureId,now});
  if(!mapping||(pairs!==null&&!pairsMatchMapping(pairs,mapping)))return null;
  return makeOfflineFixtureEspnReviewPacket(input,mapping,scopeId);
}

function bindingMatchesPacket(binding,packet){
  return !!packet&&packet.schemaVersion===binding.schemaVersion&&
    packet.provider.snapshotDigest===binding.providerDigest&&
    packet.espn.digest===binding.espnDigest&&packet.packetDigest===binding.packetDigest&&
    isDeepStrictEqual(binding.selection,packet.selection)&&binding.custodyScopeId===packet.custodyScopeId;
}

function sourceProvenanceBody(binding,packet,providerReceivedAt){
  return {binding,providerSource:packet.provider.source,providerSchemaVersion:1,
    providerCapturedAt:packet.provider.capturedAt,providerReceivedAt,
    providerRecordDigest:packet.provider.recordDigest,
    espnSource:packet.espn.source,espnSchemaVersion:1,espnCapturedAt:packet.espn.capturedAt};
}

function sourceBindingVersion(mappingAuthority,durableCustody){
  return durableCustody!==undefined?3:mappingAuthority!==undefined?2:1;
}

function bindingMatchesProvenance(binding,packet,receivedAt,custody){
  if(!bindingMatchesPacket(binding,packet))return false;
  if(custody===undefined)return true;
  const {provenance,...record}=binding;
  return isDeepStrictEqual(readEnvelope(custody,"SOURCE_BINDING",provenance),
    sourceProvenanceBody(record,packet,receivedAt));
}

module.exports={loadSelectedEvidence,bindingMatchesProvenance,sourceBindingVersion,sourceProvenanceBody};
