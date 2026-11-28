"use strict";

const {isDeepStrictEqual}=require("node:util");
const {makeOfflineFixtureEspnReviewPacket}=require("./offline-fixture-espn-review-packet");
const {sanitizeOfflineEspnScoreboard}=require("./offline-espn-scoreboard-custody");
const {readTrustedMapping,pairsMatchMapping}=require("./offline-trusted-mapping-inventory");

async function loadSelectedEvidence({db,tx,authority,input,pairs=null}){
  const {fixtureId,now,espnScoreboard}=input;
  const normalized=sanitizeOfflineEspnScoreboard(espnScoreboard);
  if(!normalized||!isDeepStrictEqual(normalized,espnScoreboard))return null;
  const mapping=await readTrustedMapping({db,tx,authority,fixtureId,now});
  if(!mapping||(pairs!==null&&!pairsMatchMapping(pairs,mapping)))return null;
  return makeOfflineFixtureEspnReviewPacket(input,mapping);
}

function bindingMatchesPacket(binding,packet){
  return !!packet&&packet.schemaVersion===binding.schemaVersion&&
    packet.provider.snapshotDigest===binding.providerDigest&&
    packet.espn.digest===binding.espnDigest&&packet.packetDigest===binding.packetDigest&&
    isDeepStrictEqual(binding.selection,packet.selection);
}

module.exports={loadSelectedEvidence,bindingMatchesPacket};
