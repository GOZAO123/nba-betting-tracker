'use strict';
const {BUDGET_PATH}=require('../offline-identity-quota-firestore-reserve.js');
const {test}=require('node:test');const assert=require('node:assert/strict');const {createHash}=require('node:crypto');
const {makeCombinedAuthorization}=require('./combined-authorization.cjs');
const {makeFixtureBoundCollection}=require('./fixture-bound-collection.cjs');
const {resolveOfflineQuoteSelection}=require('../provider-player-quote-snapshot.js');
const {catalog,fixture}=require('../one-quote-rehearsal-fixtures.js');
const {makeScopeBoundApprovalSchema}=require('./scope-bound-approval.cjs');
const {makeOfflineFixtureReviewJournal}=require('../offline-fixtures-review-journal-firestore.js');
const {makeOfflineFixtureEspnReviewPacket:makePacket}=require('../offline-fixture-espn-review-packet.js');
const {extractOfflineFixtureTeamEvidence:extract}=require('../offline-fixture-team-evidence.js');
const {sanitizeOfflineEspnScoreboard:sanitizeScoreboard}=require('../offline-espn-scoreboard-custody.js');
const {normalizeOfflineQuoteScope}=require('../provider-player-quote-snapshot.js');
const NOW=Date.parse('2026-11-23T16:00:00.000Z'),iso=n=>new Date(NOW+n).toISOString(),fixtureId='synthetic-combined',pr='ODDSPAPI_FIXTURES_'+'A'.repeat(32),er='ESPN_SERVER_OBS_001',approvalId='a'.repeat(32);
const rootJ='_internal/teamReview/fixtureJournals/'+fixtureId,ev=rootJ+'/events/000001',bp='_internal/teamReview/sourceBindings/'+fixtureId,pp='_internal/teamEvidence/fixtureTeamSnapshots/'+pr,ep='_internal/teamReview/espnSnapshots/'+er,ap='_internal/oneQuoteCollection/scopeBoundApprovals/'+approvalId;
const pairs=[{providerParticipantId:'5001',espnTeamId:'13'},{providerParticipantId:'5002',espnTeamId:'14'}];
const rp=pairs.flatMap(p=>['_internal/teamReview/globalProviderIds/'+p.providerParticipantId,'_internal/teamReview/globalEspnIds/'+p.espnTeamId]);
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
function event(base){return {...base,eventDigest:hash(base)};}
function head(e){return {schemaVersion:1,fixtureId,packetDigest:e.packetDigest,revision:e.revision,lastAction:e.action,latestEventDigest:e.eventDigest,updatedAt:e.reviewedAt};}
function setup(){
 const receipt=extract([{fixtureId,sportId:11,tournamentId:132,statusId:0,hasOdds:true,startTime:iso(10800000),updatedAt:iso(-120000),participant1Id:'5001',participant2Id:'5002',participant1Name:'Synthetic Red',participant2Name:'Synthetic Blue'}],{reference:pr,capturedAt:iso(-60000)},NOW);assert.ok(receipt);
 const scoreboard=sanitizeScoreboard({events:[{id:'401001234',date:iso(10800000),status:{type:{state:'pre'}},season:{type:2},competitions:[{competitors:[{homeAway:'home',team:{id:'13',displayName:'Synthetic ESPN Red'}},{homeAway:'away',team:{id:'14',displayName:'Synthetic ESPN Blue'}}]}]}]});assert.ok(scoreboard);
 const packet=makePacket({fixtureId,providerReceipt:receipt,espnScoreboard:scoreboard,espnMetadata:{reference:er,capturedAt:iso(-30000)},now:NOW});assert.ok(packet);
 const e=event({schemaVersion:1,fixtureId,revision:1,action:'APPROVE',reviewedAt:iso(-10000),packetDigest:packet.packetDigest,reviewMethod:'MANUAL_TWO_SOURCE_FIXTURES_ID_REVIEW',reviewerReference:'SYNTHETIC_REVIEWER',pairs});
 const scope={participant1Id:'5001',participant2Id:'5002',startTime:iso(10800000),playerName:'Synthetic Athlete',family:'PTS',line:20.5};
 const review={fixtureId,reviewRevision:1,reviewEventDigest:e.eventDigest,sourcePacketDigest:packet.packetDigest,participant1Id:'5001',participant2Id:'5002',startTime:NOW+10800000,validUntilMs:NOW+29*60000};
 const approval=makeScopeBoundApprovalSchema(normalizeOfflineQuoteScope).create(scope,review,NOW-5000,NOW+60000);assert.ok(approval);
 const docs=new Map([[ap,approval],[rootJ,head(e)],[ev,e],[bp,{schemaVersion:1,fixtureId,providerReference:pr,espnReference:er,providerDigest:packet.provider.snapshotDigest,espnDigest:packet.espn.digest,packetDigest:packet.packetDigest}],[pp,{...receipt,receivedAt:iso(-30000)}],[ep,{schemaVersion:1,source:'ESPN_NBA_SCOREBOARD',reference:er,capturedAt:iso(-30000),scoreboard}],...rp.map((p,i)=>[p,{schemaVersion:1,...pairs[Math.floor(i/2)],fixtureIds:[fixtureId]}])].map(([k,v])=>[k,structuredClone(v)]));
 const s={docs,reads:[],writes:[],attempts:0,clock:NOW,retry:false,fail:false,request:{auth:{uid:'synthetic-owner',token:{email_verified:true}},data:{}}};let queue=Promise.resolve();
 const db={doc:p=>({path:p,get(){throw Error('Direct reads forbidden');}}),runTransaction(fn){const job=queue.then(async()=>{for(let i=0;i<(s.retry?2:1);i++){s.attempts++;const pending=[];const tx={async get(ref){assert.equal(pending.length,0,'reads before writes');s.reads.push([s.attempts,ref.path]);return {exists:docs.has(ref.path),data:()=>structuredClone(docs.get(ref.path))};},update(ref,patch){assert.equal(ref.path,ap);assert.deepEqual(Object.keys(patch),['claimedAtMs']);pending.push([ref.path,patch]);}};const ok=await fn(tx);if(s.retry&&i===0)continue;if(s.fail)throw Error('Synthetic failed commit');for(const [p,v] of pending){docs.set(p,{...docs.get(p),...v});s.writes.push(p);}return ok;}});queue=job.catch(()=>{});return job;}};
 s.config={enabled:true,db,ownerUid:'synthetic-owner',approvalId,scope,normalizeOfflineQuoteScope,makeOfflineFixtureReviewJournal,makePacket,sanitizeScoreboard,now:()=>s.clock};s.run=()=>makeCombinedAuthorization(s.config)(s.request);return s;
}


const {makeOfflineLinkedQuoteCollector}=require('../offline-one-quote-approval.js');
const TEAM=/^_internal\/teamEvidence\/providerSnapshots\/ODDSPAPI_MANUAL_[A-F0-9]{32}$/;
const QUOTE=/^_internal\/quoteEvidence\/providerObservations\/[a-f0-9]{64}$/;
function actual(){
 const s=setup(),trace=[],violations=[]; const original=s.config.db; let queue=Promise.resolve();
 const safe=(p)=>TEAM.test(p)||QUOTE.test(p);
 const db={doc:original.doc,runTransaction(fn){const job=queue.then(async()=>{
  const pending=[],read=new Set(); const tx={async get(ref){if(pending.length)throw Error('Read after write');read.add(ref.path);if(ref.path===BUDGET_PATH){trace.push('reserve');assert.equal(s.docs.get(ap).claimedAtMs,NOW);if(s.quotaFail)throw Error('Synthetic quota denial');}return {exists:s.docs.has(ref.path),data:()=>structuredClone(s.docs.get(ref.path))};},
  update(ref,patch){if(ref.path!==ap||!read.has(ap)||Object.keys(patch).join()!=='claimedAtMs'){violations.push('update');throw Error('Unexpected update');}pending.push(['update',ref.path,patch]);},
  set(ref,value){assert.equal(ref.path,BUDGET_PATH);assert.ok(read.has(BUDGET_PATH));assert.equal(value.reserved,(s.docs.get(BUDGET_PATH)?.reserved??0)+2);pending.push(['quota',ref.path,value]);},
  create(ref,value){if(!safe(ref.path)||!read.has(ref.path)||s.docs.has(ref.path)){violations.push('create');throw Error('Unexpected create');}pending.push(['create',ref.path,structuredClone(value)]);}};
  const result=await fn(tx); if(s.fail||pending.some(([kind,p])=>kind==='create'&&((s.failTeam&&TEAM.test(p))||(s.failQuote&&QUOTE.test(p)))))throw Error('Synthetic commit failure');
  for(const [kind,p,v] of pending){s.docs.set(p,kind==='update'?{...s.docs.get(p),...v}:v);s.writes.push(p);if(kind!=='quota')trace.push(kind==='update'?'claim':TEAM.test(p)?'team-create':'quote-create');}return result;
 });queue=job.catch(()=>{});return job;}};
 const odds=fixture(); odds.fixtureId=fixtureId;odds.startTime=s.config.scope.startTime;
 for(const o of Object.values(odds.bookmakerOdds['betano.pt'].markets['91001'].outcomes))for(const p of Object.values(o.players)){p.playerName=s.config.scope.playerName;p.changedAt=iso(-120000);}
 const config={...s.config,db,expectedFixtureId:fixtureId,resolveOfflineQuoteSelection,makeOfflineLinkedQuoteCollector,
 async fetchCatalogue(){trace.push('catalogue');if(s.catFail)throw Error('Synthetic catalogue failure');return catalog();},
 async fetchOdds(){trace.push('odds');if(s.oddsFail)throw Error('Synthetic odds failure');return [odds];},
 async readPrivateEvidence(p){if(!safe(p)){violations.push('read');throw Error('Unexpected private read');}trace.push(QUOTE.test(p)?'quote-read':'team-read');const v=structuredClone(s.docs.get(p));if(s.tamperLink&&QUOTE.test(p)&&v)v.quote.digest='0'.repeat(64);return v;}
 };
 return {s,trace,violations,config,odds,run:()=>makeFixtureBoundCollection(config)(s.request),privateDocs:()=>[...s.docs].filter(([p])=>safe(p))};
}
test('actual collector stores and links two private receipts after committed permit',async()=>{const x=actual();assert.deepEqual(await x.run(),{status:'LINKED_UNREVIEWED'});assert.deepEqual(x.trace,['claim','reserve','catalogue','odds','team-create','quote-create','quote-read','team-read']);assert.equal(x.privateDocs().length,2);assert.deepEqual(x.violations,[]);const q=x.privateDocs().find(([p])=>QUOTE.test(p))[1].quote;assert.equal(q.fixtureId,fixtureId);assert.equal(q.family,'PTS');assert.equal(q.line,20.5);for(const k of ['bookmakerVerified','espnPlayerVerified','autoLineSelected','captureAllowed'])assert.equal(q[k],false);assert.doesNotMatch(JSON.stringify(x.privateDocs()),/SYNTHETIC_PRIVATE_KEY_DO_NOT_STORE/);});
for(const [name,mutate] of [['disabled',x=>x.config.enabled=false],['wrong owner',x=>x.s.request.auth.uid='other'],['missing review',x=>x.s.docs.delete(rootJ)],['failed claim commit',x=>x.s.fail=true]])test(name,async()=>{const x=actual();mutate(x);assert.deepEqual(await x.run(),{status:'DENIED'});assert.deepEqual(x.trace,[]);assert.equal(x.privateDocs().length,0);assert.deepEqual(x.violations,[]);});
for(const [name,mutate,trace] of [['quota denial',x=>x.s.quotaFail=true,['claim','reserve']],['catalogue failure',x=>x.s.catFail=true,['claim','reserve','catalogue']],['odds failure',x=>x.s.oddsFail=true,['claim','reserve','catalogue','odds']],['substituted fixture',x=>x.odds.fixtureId='different',['claim','reserve','catalogue','odds']]])test(name,async()=>{const x=actual();mutate(x);assert.deepEqual(await x.run(),{status:'ATTEMPT_FAILED'});assert.deepEqual(x.trace,trace);assert.equal(x.privateDocs().length,0);assert.deepEqual(await x.run(),{status:'DENIED'});assert.deepEqual(x.trace,trace);assert.deepEqual(x.violations,[]);});
for(const [name,flag,count] of [['fixture receipt commit failure','failTeam',0],['quote receipt commit failure','failQuote',1],['tampered linkage read','tamperLink',2]])test(name,async()=>{const x=actual();x.s[flag]=true;assert.deepEqual(await x.run(),{status:'UNLINKED'});assert.equal(x.privateDocs().length,count);assert.equal(x.trace.filter(t=>t==='odds').length,1);assert.deepEqual(await x.run(),{status:'DENIED'});assert.deepEqual(x.violations,[]);});
test('successful collection replay cannot reserve or fetch again',async()=>{const x=actual();assert.equal((await x.run()).status,'LINKED_UNREVIEWED');const prior=[...x.trace];assert.equal((await x.run()).status,'DENIED');assert.deepEqual(x.trace,prior);assert.deepEqual(x.violations,[]);});

const {makeOfflineFixedTransportCollection}=require('./fixed-transport-collection.cjs');
const SYNTHETIC_KEY='SYNTHETIC_OFFLINE_FIXED_TRANSPORT_ONLY';
const providerPaths=['/v4/markets','/v4/odds-by-tournaments'];

function fixedTransport(){
 const x=actual();
 const effects={credentials:0,http:[]};
 const options={...x.config,
  getApiKey(){
   assert.equal(x.s.docs.get(ap).claimedAtMs,NOW);
   assert.ok(x.s.docs.get(BUDGET_PATH)?.reserved>=2,'quota must be committed before credential access');
   effects.credentials++;
   return SYNTHETIC_KEY;
  },
  async fetchImpl(target,settings){
   const url=new URL(target);
   const index=effects.http.length;
   assert.equal(url.origin,'https://api.oddspapi.io');
   assert.equal(url.pathname,providerPaths[index]);
   assert.ok(url.searchParams.get('apiKey')===SYNTHETIC_KEY,'expected synthetic credential');
   url.searchParams.delete('apiKey');
   assert.deepEqual(Object.fromEntries(url.searchParams),index===0?{language:'en'}:
    {tournamentIds:'132',bookmaker:'betano.pt',language:'en',verbosity:'3'});
   assert.equal(settings.method,'GET');
   assert.equal(settings.redirect,'error');
   assert.equal(settings.cache,'no-store');
   assert.equal(settings.credentials,'omit');
   assert.deepEqual(settings.headers,{Accept:'application/json'});
   assert.ok(settings.signal instanceof AbortSignal && !settings.signal.aborted);
   assert.ok(x.s.docs.get(BUDGET_PATH)?.reserved>=2,'quota must be committed before HTTP');
   effects.http.push(url.pathname);
   if(index===0&&x.s.invalidCatalogue)return Response.json([]);
   if(index===x.s.httpFailure)return new Response(null,{status:503});
   return Response.json(index===0?catalog():[x.odds]);
  }
 };
 return {...x,effects,options,run:()=>makeOfflineFixedTransportCollection(options)(x.s.request)};
}

test('fixed transport commits quota before credentials, calls exactly two endpoints and preserves evidence',async()=>{
 const x=fixedTransport();
 const run=makeOfflineFixedTransportCollection(x.options);
 assert.deepEqual(x.effects,{credentials:0,http:[]});
 assert.deepEqual(await run(x.s.request),{status:'LINKED_UNREVIEWED'});
 assert.deepEqual(x.effects,{credentials:2,http:providerPaths});
 assert.equal(x.s.docs.get(BUDGET_PATH).reserved,2);
 const [fixturePath,quotePath]=x.s.writes.slice(-2);
 assert.ok(TEAM.test(fixturePath)&&QUOTE.test(quotePath));
 const stored=x.s.docs.get(quotePath).quote;
 for(const [side,id] of [['Over','92001'],['Under','92002']]){
  const original=x.odds.bookmakerOdds['betano.pt'].markets['91001'].outcomes[id].players['93001'];
  assert.equal(stored.outcomes[side].price,original.price);
  assert.equal(stored.outcomes[side].changedAt,original.changedAt);
 }
 for(const key of ['bookmakerVerified','espnPlayerVerified','captureAllowed'])assert.equal(stored[key],false);
 assert.equal(JSON.stringify(x.privateDocs()).includes(SYNTHETIC_KEY),false);
 assert.deepEqual(await run(x.s.request),{status:'DENIED'});
 assert.deepEqual(x.effects,{credentials:2,http:providerPaths});
});

test('disabled fixed transport stays inert and enabled mode has no default fetch',async()=>{
 const x=fixedTransport();
 const disabled=makeOfflineFixedTransportCollection({
  enabled:false,get getApiKey(){throw Error('disabled getter read');},
  get fetchImpl(){throw Error('disabled fetch read');}
 });
 assert.deepEqual(await disabled(x.s.request),{status:'DENIED'});
 assert.throws(()=>makeOfflineFixedTransportCollection({...x.options,fetchImpl:undefined}),
  /Missing trusted provider transport dependencies/);
 assert.deepEqual(x.effects,{credentials:0,http:[]});
 assert.equal(x.s.docs.has(BUDGET_PATH),false);
});

for(const [label,mutate] of [
 ['wrong owner',x=>x.s.request.auth.uid='other'],
 ['unverified owner',x=>x.s.request.auth.token.email_verified=false],
 ['expired permit',x=>x.s.clock=NOW+60000],
 ['invalid permit',x=>x.s.docs.get(ap).scopeDigest='0'.repeat(64)],
 ['browser transport overrides',x=>x.s.request.data={
  origin:'https://example.invalid',path:'/unexpected',headers:{Authorization:'synthetic'},
  apiKey:'BROWSER_SYNTHETIC',tournamentIds:'1'
 }]
]){
 test('fixed transport denies '+label+' before quota, credential or HTTP',async()=>{
  const x=fixedTransport();mutate(x);
  assert.deepEqual(await x.run(),{status:'DENIED'});
  assert.deepEqual(x.effects,{credentials:0,http:[]});
  assert.equal(x.s.docs.has(BUDGET_PATH),false);
 });
}

for(const [mode,committed] of [['claim-lost',0],['quota-lost',2],['quota-fabricated',2],['quota-exhausted',5]]){
 test('fixed transport denies '+mode+' without credential or HTTP',async()=>{
  const x=fixedTransport();
  const db=x.options.db;
  x.options.db={...db,async runTransaction(work,options){
   const result=await db.runTransaction(work,options);
   if((mode==='claim-lost'&&result?.claimedAtMs===NOW)||(mode==='quota-lost'&&options?.maxAttempts===5))
    throw Error(SYNTHETIC_KEY);
   if(mode==='quota-fabricated'&&options?.maxAttempts===5)return {...result};
   return result;
  }};
  if(mode==='quota-exhausted')x.s.docs.set(BUDGET_PATH,{utcDay:iso(0).slice(0,10),reserved:5,limit:6});
  assert.deepEqual(await x.run(),{status:mode==='claim-lost'?'DENIED':'ATTEMPT_FAILED'});
  assert.equal(x.s.docs.get(ap).claimedAtMs,NOW);
  assert.equal(x.s.docs.get(BUDGET_PATH)?.reserved??0,committed);
  assert.deepEqual(x.effects,{credentials:0,http:[]});
  assert.deepEqual(await x.run(),{status:'DENIED'});
 });
}

for(const [mode,configure,count] of [
 ['catalogue HTTP error',x=>x.s.httpFailure=0,1],
 ['odds HTTP error',x=>x.s.httpFailure=1,2],
 ['invalid catalogue',x=>x.s.invalidCatalogue=true,1],
 ['substituted fixture',x=>x.odds.fixtureId='synthetic-substitute',2],
 ['substituted player',x=>{
  for(const row of Object.values(x.odds.bookmakerOdds['betano.pt'].markets['91001'].outcomes))
   for(const player of Object.values(row.players))player.playerName='Different Player';
 },2],
 ['missing authorized line',x=>x.options.fetchImpl=async(target,options)=>{
  const url=new URL(target);
  x.effects.http.push(url.pathname);
  return Response.json(url.pathname===providerPaths[0]?catalog().map(m=>({...m,handicap:99.5})):[x.odds]);
 },2],
 ['unavailable authorized family',x=>x.options.fetchImpl=async(target,options)=>{
  const url=new URL(target);
  x.effects.http.push(url.pathname);
  return Response.json(url.pathname===providerPaths[0]?catalog().map(m=>({...m,marketName:'Over Under Player Assists (incl. overtime)'})):[x.odds]);
 },2]
]){
 test('fixed transport refuses '+mode+' without evidence or refund',async()=>{
  const x=fixedTransport();configure(x);
  assert.deepEqual(await x.run(),{status:'ATTEMPT_FAILED'});
  assert.deepEqual(x.effects,{credentials:count,http:providerPaths.slice(0,count)});
  assert.equal(x.s.docs.get(BUDGET_PATH).reserved,2);
  assert.deepEqual(x.privateDocs(),[]);
  assert.deepEqual(await x.run(),{status:'DENIED'});
 });
}

test('expiry during asynchronous credential lookup prevents HTTP execution',async()=>{
 const x=fixedTransport();
 const getter=x.options.getApiKey;
 x.options.getApiKey=async()=>{
  const credential=getter();
  await Promise.resolve();
  x.s.clock=NOW+60000;
  return credential;
 };
 assert.deepEqual(await x.run(),{status:'ATTEMPT_FAILED'});
 assert.deepEqual(x.effects,{credentials:1,http:[]});
 assert.equal(x.s.docs.get(BUDGET_PATH).reserved,2);
 assert.deepEqual(x.privateDocs(),[]);
});

test('expiry between the catalogue and odds requests prevents a second credential read',async()=>{
 const x=fixedTransport();
 x.options.waitBetweenRequests=async()=>{x.s.clock=NOW+60000;};
 assert.deepEqual(await x.run(),{status:'ATTEMPT_FAILED'});
 assert.deepEqual(x.effects,{credentials:1,http:[providerPaths[0]]});
 assert.equal(x.s.docs.get(BUDGET_PATH).reserved,2);
 assert.deepEqual(x.privateDocs(),[]);
});

test('concurrent same-permit calls produce a single pair of HTTP attempts',async()=>{
 const x=fixedTransport();
 const run=makeOfflineFixedTransportCollection(x.options);
 const results=await Promise.all(Array.from({length:4},()=>run(x.s.request)));
 assert.equal(results.filter(r=>r.status==='LINKED_UNREVIEWED').length,1);
 assert.equal(results.filter(r=>r.status==='DENIED').length,3);
 assert.deepEqual(x.effects,{credentials:2,http:providerPaths});
 assert.equal(x.s.docs.get(BUDGET_PATH).reserved,2);
});
