'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {extractOfflineFixtureTeamEvidence}=require('./offline-fixture-team-evidence');
const {makeOfflineFixtureEspnReviewPacket:packet}=require('./offline-fixture-espn-review-packet');
const {readTrustedMapping,retireTrustedMapping}=require('./offline-trusted-mapping-inventory');
const {mappingFixture}=require('./offline-mapping-rehearsal-fixtures.cjs');

const now=Date.parse('2026-11-23T16:00:00.000Z');
const fixtureId='synthetic-fixture-1', start=now+10800000;
const iso=n=>new Date(n).toISOString();
const source=extractOfflineFixtureTeamEvidence([{
 fixtureId,sportId:11,tournamentId:132,statusId:0,hasOdds:true,startTime:iso(start),
 updatedAt:iso(now-120000),participant1Id:'5001',participant2Id:'5002',
 participant1Name:'Synthetic One',participant2Name:'Synthetic Two'
}],{reference:'ODDSPAPI_FIXTURES_'+'A'.repeat(32),capturedAt:iso(now-1000)},now);
const metadata={reference:'ESPN_SYNTHETIC_SELECTED',capturedAt:iso(now-1000)};
function event(id='401001234',first='13',second='14',date=start){
 return {id,date:iso(date),status:{type:{state:'pre'}},season:{type:2},
  competitions:[{competitors:[
   {homeAway:'home',team:{id:first,displayName:'Synthetic One'}},
   {homeAway:'away',team:{id:second,displayName:'Synthetic Two'}}
  ]}]};
}

function setup(options){
 const envelope=mappingFixture(fixtureId,now,options);
 const docs=new Map([[envelope.headPath,envelope.head],[envelope.revisionPath,envelope.row]]);
 const db={doc:path=>({path}),collection:path=>({path,limit:limit=>({path,limit})})};
 const tx={async get({path,limit}){
  if(limit)return {docs:[...docs.keys()].filter(key=>key.startsWith(path+'/'))
   .slice(0,limit).map(key=>({id:key.slice(path.length+1)}))};
  return {exists:docs.has(path),data:()=>structuredClone(docs.get(path))};
 }};
 const transactional={...db,async runTransaction(work){
  const writes=[];
  const result=await work({...tx,
   create(ref,value){assert.equal(docs.has(ref.path),false);writes.push(()=>docs.set(ref.path,value));},
   update(ref,value){assert.equal(docs.has(ref.path),true);writes.push(()=>docs.set(ref.path,value));},
   delete(ref){writes.push(()=>docs.delete(ref.path));}
  });
  for(const write of writes)write();
  return result;
 }};
 return {...envelope,docs,db:transactional,read:(authority=envelope.authority,clock=now)=>
  readTrustedMapping({db,tx,authority,fixtureId,now:clock})};
}

function make(events,mapping,changes={}){
 return packet({fixtureId,providerReceipt:source,espnScoreboard:{events},espnMetadata:metadata,now,...changes},mapping);
}

test('two simultaneous games and a nearby game with matching names select by exact IDs regardless of list order',async()=>{
 const trusted=await setup().read();
 const events=[event('401001235','91','92'),event(),event('401001236','93','94',start+240000)];
 const original=structuredClone(events);
 assert.equal(make(events,undefined),null);
 for(const list of [[event()],events,[...events].reverse()]){
  const selected=make(list,trusted);
  assert.equal(selected.schemaVersion,2);
  assert.equal(selected.espn.eventId,'401001234');
  assert.equal(selected.approved,false);
  assert.equal(selected.selection.homeProviderParticipantId,null);
 }
 assert.deepEqual(events,original);
});

test('unselected event mutations change the full-board and packet digests while selected event digest remains stable',async()=>{
 const trusted=await setup().read();
 const events=[event(),event('401001235','91','92')];
 const original=make(events,trusted);
 events[1].competitions[0].competitors[0].team.displayName='Synthetic Changed';
 const changed=make(events,trusted);
 assert.equal(changed.espn.digest,original.espn.digest);
 assert.notEqual(changed.selection.espnScoreboardDigest,original.selection.espnScoreboardDigest);
 assert.notEqual(changed.packetDigest,original.packetDigest);
});

test('independent orientation and expected event ID constrain the match without resolving ambiguity',async()=>{
 const trusted=await setup({homeProviderParticipantId:'5002',expectedEventId:'401001234'}).read();
 assert.ok(make([event('401001234','14','13')],trusted));
 assert.equal(make([event()],trusted),null);
 assert.equal(make([event('401001235','14','13')],trusted),null);
 assert.equal(make([event('401001234','14','13'),event('401001235','14','13')],trusted),null);
});

const invalidEvents=[
 ['matching names with unrelated IDs',()=>[event('401001235','91','92')]],
 ['duplicate event ID anywhere',()=>[event(),event('401001234','91','92')]],
 ['same mapped teams twice',()=>[event(),event('401001235','14','13')]],
 ['missing opponent',()=>{const e=event();e.competitions[0].competitors.pop();return [e];}],
 ['two identical team IDs',()=>[event('401001234','13','13')]],
 ['no away role',()=>{const e=event();e.competitions[0].competitors[1].homeAway='home';return [e];}],
 ['moved outside tolerance',()=>[event('401001234','13','14',start+300001)]],
 ['postponed game',()=>{const e=event();e.status.type.name='STATUS_POSTPONED';return [e];}],
 ['cancelled game',()=>{const e=event();e.status.type.name='STATUS_CANCELED';return [e];}],
 ['in progress',()=>{const e=event();e.status.type.state='in';return [e];}],
 ['already completed',()=>{const e=event();e.status.type.completed=true;return [e];}],
 ['unsupported season',()=>{const e=event();e.season.type=1;return [e];}]
];
for(const [description,events] of invalidEvents){
 test('selected path denies '+description,async()=>{
  assert.equal(make(events(),await setup().read()),null);
 });
}

test('future and stale source clocks are denied',async()=>{
 const trusted=await setup().read();
 for(const offset of [1000,-1900000]){
  assert.equal(make([event()],trusted,{espnMetadata:{...metadata,capturedAt:iso(now+offset)}}),null);
 }
 assert.equal(make([event()],trusted,{providerReceipt:{...source,capturedAt:iso(now+1000)}}),null);
});

const invalidRevisions=[
 ['missing provider identity',row=>row.forward.pop()],
 ['missing ESPN identity',row=>row.reverse.pop()],
 ['additional provider identity',row=>row.forward.push({providerParticipantId:'5999',espnTeamId:'999'})],
 ['additional ESPN identity',row=>row.reverse.push({providerParticipantId:'5999',espnTeamId:'999'})],
 ['duplicate provider identity',row=>{row.forward[29].providerParticipantId='5001';}],
 ['duplicate ESPN identity',row=>{row.reverse[29].espnTeamId='13';}],
 ['contradictory reverse',row=>{row.reverse[0].providerParticipantId='5002';}],
 ['missing reverse',row=>{row.reverse=[];}],
 ['equal counts with wrong provider and ESPN sets',row=>{
  row.forward[29].providerParticipantId=row.reverse[29].providerParticipantId='5999';
  row.forward[29].espnTeamId=row.reverse[29].espnTeamId='999';
 }],
 ['wrong schema version',row=>{row.schemaVersion=1;}],
 ['future validity',row=>{row.validFromMs=now+1;}],
 ['expiry boundary',row=>{row.expiresAtMs=now;}]
];
for(const [description,mutate] of invalidRevisions){
 test('independent mapping pins reject '+description,async()=>{
  assert.equal(await setup({mutate}).read(),null);
 });
}

test('opaque authority and validated mapping reject complete flags and untrusted circular submissions',async()=>{
 const state=setup();
 assert.equal(await state.read({complete:true,expectedProviderIds:state.row.forward.map(p=>p.providerParticipantId)}),null);
 assert.equal(make([event()],{...await state.read(),complete:true}),null);
 assert.ok(await state.read());
});

test('missing or replaced head and tampered revision digest deny revalidation',async()=>{
 const state=setup();
 state.docs.set(state.headPath,{...state.head,revision:2});
 assert.equal(await state.read(),null);
 state.docs.set(state.headPath,state.head);
 state.docs.set(state.revisionPath,{...state.row,digest:'0'.repeat(64)});
 assert.equal(await state.read(),null);
 state.docs.delete(state.headPath);
 assert.equal(await state.read(),null);
});

test('a missing relevant head with an orphaned journal event denies completeness',async()=>{
 const state=setup();
 state.docs.set('_internal/teamReview/fixtureJournals/'+fixtureId+'/events/000002',{synthetic:true});
 assert.equal(await state.read(),null);
});

test('claims outside the independent fixture review set and unrelated conflicting registry rows fail closed',async()=>{
 const state=setup();
 const root='_internal/teamReview/';
 const claim={schemaVersion:1,providerParticipantId:'5030',espnTeamId:'97',fixtureIds:['synthetic-unlisted-fixture']};
 state.docs.set(root+'globalProviderIds/5030',claim);
 state.docs.set(root+'globalEspnIds/97',claim);
 assert.equal(await state.read(),null);
 state.docs.clear();
 state.docs.set(state.headPath,state.head);
 state.docs.set(state.revisionPath,state.row);
 state.docs.set(root+'globalProviderIds/5030',{...claim,espnTeamId:'13',fixtureIds:[fixtureId]});
 assert.equal(await state.read(),null);
});

const otherFixture='synthetic-fixture-2';
const journalRoot='_internal/teamReview/fixtureJournals/';
const pairList=[{providerParticipantId:'5001',espnTeamId:'13'},{providerParticipantId:'5002',espnTeamId:'14'}];
const packetDigest='a'.repeat(64);
function seedHistory(state,id,actions=['APPROVE'],pairing=pairList){
 const head=journalRoot+id;
 let latest;
 for(const [index,action] of actions.entries()){
  const event={schemaVersion:1,fixtureId:id,revision:index+1,action,reviewedAt:iso(now-2000+index),
   packetDigest,reviewMethod:'MANUAL_TWO_SOURCE_FIXTURES_ID_REVIEW',reviewerReference:'SYNTHETIC_REVIEW',
   pairs:action==='APPROVE'?pairing:null};
  latest={...event,eventDigest:createHash('sha256').update(JSON.stringify(event)).digest('hex')};
  state.docs.set(head+'/events/'+String(event.revision).padStart(6,'0'),latest);
 }
 state.docs.set(head,{schemaVersion:1,fixtureId:id,packetDigest,revision:latest.revision,
  lastAction:latest.action,latestEventDigest:latest.eventDigest,updatedAt:latest.reviewedAt});
}

function seedRegistry(state,fixtures){
 for(const pair of pairList){
  const row={schemaVersion:1,...pair,fixtureIds:fixtures};
  state.docs.set('_internal/teamReview/globalProviderIds/'+pair.providerParticipantId,row);
  state.docs.set('_internal/teamReview/globalEspnIds/'+pair.espnTeamId,row);
 }
}

test('trusted scope cannot shrink or change for the same approved revision and digest',async()=>{
 const state=setup({expectedFixtureIds:[fixtureId,otherFixture]});
 assert.ok(await state.read());
 assert.equal(await state.read(state.authorityFor({expectedFixtureIds:[fixtureId]})),null);
 assert.equal(await state.read(state.authorityFor({expectedFixtureIds:[fixtureId,'synthetic-other']})),null);
 assert.equal(await state.read(state.authorityFor({expectedFixtureIds:[otherFixture]})),null);
});

test('scope coverage cannot see an omitted fixture journal if privileged state omits all registry claims',async()=>{
 const state=setup();
 seedHistory(state,otherFixture,['APPROVE'],[{providerParticipantId:'5001',espnTeamId:'14'},
  {providerParticipantId:'5002',espnTeamId:'13'}]);
 // This is a deliberate boundary characterization. An unlisted journal with
 // its registry writes missing cannot be discovered inside the pinned scope.
 assert.ok(await state.read());
});

test('two fixtures can share mappings, and removing, duplicating or contradicting a registry claim denies coverage',async()=>{
 const state=setup({expectedFixtureIds:[fixtureId,otherFixture]});
 seedHistory(state,fixtureId);seedHistory(state,otherFixture);
 seedRegistry(state,[fixtureId,otherFixture]);
 assert.ok(await state.read());
 const path='_internal/teamReview/globalEspnIds/13';
 const original=state.docs.get(path);
 state.docs.delete(path);
 assert.equal(await state.read(),null);
 for(const change of [{fixtureIds:[fixtureId]},{fixtureIds:[fixtureId,fixtureId,otherFixture]},
  {providerParticipantId:'5002'}]){
  state.docs.set(path,{...original,...change});
  assert.equal(await state.read(),null);
 }
});

test('missing initial event and malformed revoked histories deny coverage',async()=>{
 const state=setup();
 seedHistory(state,fixtureId,['APPROVE','REVOKE']);
 assert.ok(await state.read());
 const first=journalRoot+fixtureId+'/events/000001';
 state.docs.delete(first);
 assert.equal(await state.read(),null);
 seedHistory(state,fixtureId,['REJECT','REVOKE']);
 assert.equal(await state.read(),null);
 seedHistory(state,fixtureId,['APPROVE','REVOKE']);
 const last=journalRoot+fixtureId+'/events/000002';
 state.docs.set(last,{...state.docs.get(last),eventDigest:'0'.repeat(64)});
 assert.equal(await state.read(),null);
});

test('an additional event at a distant or noncanonical ID beyond an approved head denies coverage',async()=>{
 const state=setup();
 seedHistory(state,fixtureId);seedRegistry(state,[fixtureId]);
 assert.ok(await state.read());
 for(const eventId of ['000032','unexpected-id']){
  const path=journalRoot+fixtureId+'/events/'+eventId;
  state.docs.set(path,{synthetic:true});
  assert.equal(await state.read(),null);
  state.docs.delete(path);
 }
});

test('transactional retirement remains denied after an old active head is restored',async()=>{
 const state=setup();
 assert.equal(await retireTrustedMapping({db:state.db,authority:state.authority,now:()=>now}),true);
 assert.equal(state.docs.has(state.headPath),false);
 assert.equal(state.docs.get(state.retiredPath).digest,state.row.digest);
 state.docs.set(state.headPath,state.head);
 assert.equal(await state.read(),null);
 assert.equal(await retireTrustedMapping({db:state.db,authority:state.authority,now:()=>now}),false);
});

test('a newer approved revision atomically retires the prior revision and cannot be replaced by an older one',async()=>{
 const state=setup();
 const next=mappingFixture(fixtureId,now,{revision:2});
 state.docs.set(next.revisionPath,next.row);
 assert.equal(await retireTrustedMapping({db:state.db,authority:state.authority,
  replacement:next.authority,now:()=>now}),true);
 assert.equal(await state.read(),null);
 assert.ok(await state.read(next.authority));
 assert.equal(await retireTrustedMapping({db:state.db,authority:next.authority,
  replacement:state.authority,now:()=>now}),false);
 state.docs.set(state.headPath,state.head);
 assert.equal(await state.read(),null);
});
