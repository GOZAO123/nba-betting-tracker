'use strict';
const {digestMappingRevision,makeTrustedMappingAuthority}=require('./offline-trusted-mapping-inventory');

const root='_internal/teamReview/mappingInventoryHeads/';
// Independently pinned synthetic identity namespaces. The expected sets
// are supplied before any submitted revision rows are inspected.
const providerIds=Array.from({length:30},(_,i)=>String(5001+i));
const espnIds=['13','14',...Array.from({length:28},(_,i)=>String(70+i))].sort();
const pairs=providerIds.map((providerParticipantId,i)=>({providerParticipantId,espnTeamId:espnIds[i]}));

function mappingFixture(fixtureId,now,options={}){
 const {scopeId='synthetic-mapping',homeProviderParticipantId=null,expectedEventId=null,
  expectedFixtureIds=[fixtureId],revision=1,mutate=()=>{}}=options;
 const row={
  schemaVersion:2,scopeId,revision,validFromMs:now-1000,expiresAtMs:now+900000,
  fixtureIds:[...expectedFixtureIds].sort(),
  forward:structuredClone(pairs),reverse:structuredClone(pairs)
 };
 mutate(row);
 row.digest=digestMappingRevision(row);
 const authorityFor=(overrides={})=>makeTrustedMappingAuthority({
  scopeId,expectedProviderIds:providerIds,expectedEspnIds:espnIds,expectedFixtureIds,
  revision,digest:row.digest,homeProviderParticipantId,expectedEventId,...overrides
 });
 const head={schemaVersion:1,revision,digest:row.digest};
 const headPath=root+scopeId,revisionPath=headPath+'/revisions/'+revision;
 return {headPath,revisionPath,retiredPath:headPath+'/retiredRevisions/'+revision,
  head,row,authority:authorityFor(),authorityFor};
}

module.exports={root,mappingFixture};
