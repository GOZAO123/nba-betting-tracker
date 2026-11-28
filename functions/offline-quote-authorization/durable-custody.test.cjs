'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {sign,generateKeyPairSync,createPublicKey}=require('node:crypto');
const {
 makeOfflineCustodyVerifier,custodyScope,signEnvelope,readEnvelope,approvalBody,
 readApprovedCustodyIntent,issuanceBody,matchesDurableIssuance
}=require('./durable-custody.cjs');

function fixture(){
 const keys=Array.from({length:3},()=>generateKeyPairSync('ed25519'));
 const publicKeys={
  sourcePublicKey:keys[0].publicKey,operatorPublicKey:keys[1].publicKey,issuerPublicKey:keys[2].publicKey
 };
 const scopeId='synthetic-custody';
 const custody=makeOfflineCustodyVerifier({scopeId,...publicKeys});
 const signer=index=>bytes=>sign(null,bytes,keys[index].privateKey);
 const rebuild=(scope=scopeId)=>makeOfflineCustodyVerifier({
  scopeId:scope,...Object.fromEntries(Object.entries(publicKeys).map(([name,key])=>
   [name,createPublicKey(key.export({type:'spki',format:'pem'}))]))
 });
 return {custody,signer,rebuild,publicKeys};
}

function evidence(){
 const context=fixture(),{custody,signer}=context;
 const permitId='a'.repeat(32),now=10000;
 const scope={participant1Id:'5001',participant2Id:'5002',startTime:'2026-11-23T19:00:00.000Z',
  playerName:'Synthetic Athlete',family:'PTS',line:20.5};
 const review={fixtureId:'synthetic-fixture',reviewRevision:1,reviewEventDigest:'b'.repeat(64),
  sourcePacketDigest:'c'.repeat(64)};
 const intent={schemaVersion:1,intentId:permitId,scope,...review,approvedAtMs:1000,
  intentExpiresAtMs:20000,maxPermitLifetimeMs:15000};
 const permit={schemaVersion:2,...review,scopeDigest:'d'.repeat(64),
  issuedAtMs:3000,expiresAtMs:15000,claimedAtMs:null};
 const approval=signEnvelope(custody,'OPERATOR_INTENT',approvalBody(intent),signer(1));
 const makeHistory=(fields=permit,approved=approval,id=permitId)=>
  signEnvelope(custody,'PERMIT_ISSUANCE',issuanceBody(id,fields,approved),signer(2));
 return {context,intent,permit,approval,makeHistory,check:(overrides={})=>
  matchesDurableIssuance({custody,history:makeHistory(),permitId,permit,scope,now,...overrides})};
}

test('fresh verifier reconstructed from public pins authenticates the exact historical record',()=>{
 const {custody,rebuild,signer}=fixture();
 const body={fixtureId:'synthetic-test',evidence:{scoreboardDigest:'a'.repeat(64),version:3}};
 const envelope=signEnvelope(custody,'SOURCE_BINDING',body,signer(0));
 const fresh=rebuild();
 assert.notEqual(fresh,custody);
 assert.equal(custodyScope(fresh),'synthetic-custody');
 assert.deepEqual(readEnvelope(fresh,'SOURCE_BINDING',envelope),body);
 assert.deepEqual(readEnvelope(fresh,'SOURCE_BINDING',{...envelope,body:{evidence:body.evidence,fixtureId:body.fixtureId}}),body);
 assert.equal(readEnvelope(rebuild('other-scope'),'SOURCE_BINDING',envelope),null);
});

test('authority requires distinct public keys and ignores forged object claims',()=>{
 const {publicKeys,custody,signer}=fixture();
 assert.throws(()=>makeOfflineCustodyVerifier({scopeId:'synthetic-custody',...publicKeys,
  operatorPublicKey:publicKeys.sourcePublicKey}),TypeError);
 const envelope=signEnvelope(custody,'SOURCE_BINDING',{fixtureId:'synthetic-test'},signer(0));
 assert.equal(readEnvelope({scopeId:'synthetic-custody',...publicKeys},'SOURCE_BINDING',envelope),null);
 assert.equal(signEnvelope(custody,'SOURCE_BINDING',envelope.body,signer(1)),null);
 assert.equal(readEnvelope(custody,'OPERATOR_INTENT',{...envelope,purpose:'OPERATOR_INTENT'}),null);
});

test('source envelope resists byte, version and nested evidence substitution',()=>{
 const {custody,signer}=fixture();
 const body={binding:{fixtureId:'synthetic-test',selection:{espnScoreboardDigest:'a'.repeat(64),inventoryRevision:1}}};
 const envelope=signEnvelope(custody,'SOURCE_BINDING',body,signer(0));
 const changed=structuredClone(envelope);
 changed.body.binding.selection.espnScoreboardDigest='b'.repeat(64);
 for(const invalid of [changed,{...envelope,schemaVersion:2},{...envelope,signature:envelope.signature+'='},
  {...envelope,extra:true},null])
  assert.equal(readEnvelope(custody,'SOURCE_BINDING',invalid),null);
});

test('matching durable issuance authorizes the exact approval and immutable permit after restart',()=>{
 const {check,context}=evidence();
 assert.equal(check({custody:context.rebuild()}),true);
});

test('permit fabrication, missing history and incompatible authorization versions fail closed',()=>{
 const {check,permit,makeHistory}=evidence();
 assert.equal(check({history:null}),false);
 assert.equal(check({history:{schemaVersion:1,scopeDigest:permit.scopeDigest}}),false);
 const legacy={...permit,schemaVersion:1};
 const relabeled={...permit,claimedAtMs:5000};
 assert.equal(check({permit:legacy}),false);
 assert.equal(check({permit:relabeled}),false);
 assert.equal(check({history:makeHistory({...permit,expiresAtMs:17000})}),false);
});

test('operator and issuer signatures cannot substitute one another or change approved market scope',()=>{
 const {check,context,approval,intent,makeHistory}=evidence();
 const {custody,signer}=context;
 const changed={...intent,scope:{...intent.scope,line:21.5}};
 const badSignature={...approval,body:approvalBody(changed)};
 assert.equal(check({history:makeHistory(undefined,badSignature)}),false);
 assert.equal(check({history:makeHistory(undefined,signEnvelope(custody,'OPERATOR_INTENT',approvalBody(changed),signer(1)))}),false);
 assert.equal(signEnvelope(custody,'OPERATOR_INTENT',approvalBody(intent),signer(2)),null);
 assert.equal(readApprovedCustodyIntent(custody,approvalBody(intent)),null);
});

test('valid signatures do not authorize cross-fixture or cross-permit replay',()=>{
 const {check,makeHistory,context,permit,intent}=evidence();
 const crossFixture={...permit,fixtureId:'synthetic-different-fixture'};
 assert.equal(check({history:makeHistory(crossFixture),permit:crossFixture}),false);
 assert.equal(check({permitId:'e'.repeat(32),history:makeHistory()}),false);
 const signedOtherScope=context.rebuild('synthetic-other-custody');
 assert.equal(check({custody:signedOtherScope}),false);
 const differentIntent={...intent,sourcePacketDigest:'f'.repeat(64)};
 const approval=signEnvelope(context.custody,'OPERATOR_INTENT',approvalBody(differentIntent),context.signer(1));
 assert.equal(check({history:makeHistory(undefined,approval)}),false);
});

test('issuance cannot extend signed intent freshness or lifetime',()=>{
 const {check,context,intent,makeHistory}=evidence();
 for(const change of [{intentExpiresAtMs:6000},{approvedAtMs:4000},{maxPermitLifetimeMs:5000}]){
  const approval=signEnvelope(context.custody,'OPERATOR_INTENT',approvalBody({...intent,...change}),context.signer(1));
  assert.equal(check({history:makeHistory(undefined,approval)}),false);
 }
});
