'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {makeSimulatedRecoveryAuthority}=require('./recovery-fence-rehearsal-fixture.cjs');
const {makeRecoveryFence,recoveryGeneration,recoveryIsCurrent,consumeAuthorization,recoveryMatchesMapping}=require('./recovery-fence.cjs');

const original={authorizationVersion:3,scopeId:'synthetic-custody',epoch:1,
 mappingScopeId:'synthetic-mapping',mappingRevision:1,mappingDigest:'a'.repeat(64)};
const attempt={permitId:'c'.repeat(32),authorizationDigest:'e'.repeat(64)};
const make=(sim,overrides={})=>makeRecoveryFence({...sim.current(),authority:sim.authority,...overrides});
const selection={inventoryScopeId:original.mappingScopeId,inventoryRevision:1,inventoryDigest:original.mappingDigest};

test('shared independent state gives one winner for concurrent attempts and across fresh collectors',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original);
 const results=await Promise.all(Array.from({length:12},()=>consumeAuthorization(make(sim),attempt)));
 assert.equal(results.filter(Boolean).length,1);
 assert.equal(await consumeAuthorization(make(sim),attempt),false);
});

test('a different issuance digest under the same permit identity cannot reset consumption',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original),fence=make(sim);
 assert.equal(await consumeAuthorization(fence,attempt),true);
 assert.equal(await consumeAuthorization(fence,{...attempt,authorizationDigest:'f'.repeat(64)}),false);
 assert.equal(await consumeAuthorization(fence,{...attempt,permitId:'d'.repeat(32)}),true);
});

test('advancement rejects stale and unknown generations and retains previously consumed IDs',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original),old=make(sim);
 assert.equal(await consumeAuthorization(old,attempt),true);
 assert.equal(await consumeAuthorization(make(sim,{epoch:2}),attempt),false);
 sim.advance({...original,epoch:2});
 assert.equal(await recoveryIsCurrent(old),false);
 assert.equal(await consumeAuthorization(old,{...attempt,permitId:'d'.repeat(32)}),false);
 const fresh=make(sim);
 assert.equal(await recoveryIsCurrent(fresh),true);
 assert.equal(await consumeAuthorization(fresh,attempt),false);
 assert.equal(await consumeAuthorization(fresh,{...attempt,permitId:'d'.repeat(32)}),true);
 assert.throws(()=>sim.advance(original));
});

test('mapping changes and cross-scope generation substitution fail closed',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original);
 assert.equal(await recoveryIsCurrent(make(sim,{scopeId:'other-scope'})),false);
 assert.equal(await recoveryIsCurrent(make(sim,{mappingDigest:'b'.repeat(64)})),false);
 assert.equal(recoveryMatchesMapping(make(sim),selection),true);
 assert.equal(recoveryMatchesMapping(make(sim),{...selection,inventoryRevision:2}),false);
 sim.advance({...original,epoch:2,mappingRevision:2,mappingDigest:'b'.repeat(64)});
 assert.equal(await recoveryIsCurrent(make(sim,{mappingRevision:1,mappingDigest:'a'.repeat(64)})),false);
 assert.throws(()=>sim.advance({...original,epoch:3}));
});

test('missing, malformed, unavailable or nonaffirmative authority cannot authorize',async()=>{
 assert.throws(()=>makeRecoveryFence(original));
 assert.equal(recoveryGeneration({...original}),null);
 assert.equal(await recoveryIsCurrent(undefined),false);
 const unavailable=makeRecoveryFence({...original,authority:{
  isCurrent(){throw Error('Synthetic outage');},consume(){return {ok:true};}
 }});
 assert.equal(await recoveryIsCurrent(unavailable),false);
 assert.equal(await consumeAuthorization(unavailable,attempt),false);
});

test('invalid permit or digest never reaches the independent authority',async()=>{
 let calls=0;
 const fence=makeRecoveryFence({...original,authority:{isCurrent:()=>true,consume(){calls++;return true;}}});
 for(const invalid of [{...attempt,permitId:'malformed'},{...attempt,authorizationDigest:'invalid'}])
  assert.equal(await consumeAuthorization(fence,invalid),false);
 assert.equal(calls,0);
});

test('lost acknowledgement burns the attempt and no retry is sent by the adapter',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original);
 let calls=0;
 const fence=make(sim,{authority:{isCurrent:sim.authority.isCurrent,consume(value){
  calls++;assert.equal(sim.authority.consume(value),true);throw Error('Synthetic response loss');
 }}});
 assert.equal(await consumeAuthorization(fence,attempt),false);
 assert.equal(calls,1);
 assert.equal(await consumeAuthorization(make(sim),attempt),false);
});

test('a timed-out attempt grants no permission even when the authority already consumed it',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original);
 const fence=make(sim,{timeoutMs:10,authority:{isCurrent:sim.authority.isCurrent,consume(value){
  assert.equal(sim.authority.consume(value),true);return new Promise(()=>{});
 }}});
 assert.equal(await consumeAuthorization(fence,attempt),false);
 assert.equal(await consumeAuthorization(make(sim),attempt),false);
});

test('capacity fails closed without evicting old consumption evidence',async()=>{
 const sim=makeSimulatedRecoveryAuthority(original,{maxConsumptions:1}),fence=make(sim);
 assert.equal(await consumeAuthorization(fence,attempt),true);
 assert.equal(await consumeAuthorization(fence,{...attempt,permitId:'d'.repeat(32)}),false);
 assert.equal(await consumeAuthorization(fence,attempt),false);
});
