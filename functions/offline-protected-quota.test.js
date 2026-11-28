"use strict";
const {test}=require("node:test");
const assert=require("node:assert/strict");
const {BUDGET_ID,makeOfflineQuotaAuthority,makeProtectedQuotaAttempt}=require("./offline-protected-quota");
const {BUDGET_PATH}=require("./offline-identity-quota-firestore-reserve");
const {makeSimulatedQuotaAuthority}=require("./offline-quota-rehearsal-fixture");
const midnight=Date.parse("2026-11-24T00:00:00.000Z");
const day="2026-11-23";

function harness(){
  let local=midnight-1000,trusted=local,stored=null,abort=false,repeat=false,loseAck=false;
  let tail=Promise.resolve(),calls=0;
  const simulated=makeSimulatedQuotaAuthority({now:()=>trusted});
  const authority={
    isCurrentDay:request=>simulated.authority.isCurrentDay(request),
    reserve(request){calls++;return simulated.authority.reserve(request);}
  };
  const snap=()=>({exists:stored!==null,data:()=>structuredClone(stored)});
  const db={
    doc(path){assert.equal(path,BUDGET_PATH);return {path,get:async()=>snap()};},
    runTransaction(fn){
      const next=tail.then(async()=>{
        let write;
        for(let i=0;i<(repeat?2:1);i++){
          write=undefined;
          const result=await fn({get:async()=>snap(),set(ref,value){assert.equal(ref.path,BUDGET_PATH);write=value;}});
          if(repeat&&i===0)continue;
          if(abort)throw Error("Synthetic abort");
          stored=write;
          if(loseAck)throw Error("Synthetic lost mirror acknowledgement");
          return result;
        }
      });
      tail=next.catch(()=>{});
      return next;
    }
  };
  const attempt=(id,methods=authority,timeoutMs=100)=>makeProtectedQuotaAttempt({
    quotaAuthority:makeOfflineQuotaAuthority({authority:methods,timeoutMs}),attemptId:id,getFirestore:()=>db,now:()=>local
  });
  return {attempt,authority,simulated,read:()=>stored,reset:record=>{stored=record;},calls:()=>calls,
    clock:(worker,service=worker)=>{local=worker;trusted=service;},
    faults:options=>{({abort=false,repeat=false,loseAck=false}=options);}};
}

test("one provider-wide limit permits six combined slots across callers and scopes",async()=>{
  const h=harness();
  const requests=[["discovery:1",1],["quote:scope-a:1",2],["legacy:1",1],["quote:scope-b:2",2]];
  const reservations=await Promise.all(requests.map(([id,count])=>h.attempt(id).reserve(count)));
  assert.ok(reservations.every(receipt=>receipt.utcDay===day));
  assert.equal(h.read().reserved,6);
  assert.equal(h.simulated.snapshot().reserved,6);
  await assert.rejects(h.attempt("legacy:extra").reserve(1));
});

test("Firestore rollback and deletion cannot replenish independent quota",async()=>{
  const h=harness();
  await h.attempt("legacy:old").reserve(2);
  const old=h.read();
  await h.attempt("quote:scope:permit").reserve(2);
  h.reset(old);
  await h.attempt("quote:scope:next").reserve(2);
  h.reset(null);
  await assert.rejects(h.attempt("quote:scope:seventh").reserve(1));
  assert.equal(h.simulated.snapshot().reserved,6);
});

test("duplicate or conflicting attempt identities never grant permission twice",async()=>{
  const h=harness();
  const operation=h.attempt("quote:scope:permit");
  await operation.reserve(1);
  assert.ok(await operation.checkDispatch()>0);
  await assert.rejects(operation.reserve(1));
  const replay=h.attempt("quote:scope:permit");
  await assert.rejects(replay.reserve(2));
  await assert.rejects(replay.checkDispatch());
  assert.equal(h.simulated.snapshot().reserved,1);
});

test("a Firestore floor imports older legacy reservations conservatively",async()=>{
  const h=harness();
  h.reset({utcDay:day,reserved:4,limit:6});
  assert.equal((await h.attempt("migrated:1").reserve(2)).remaining,0);
  assert.equal(h.read().reserved,6);
  assert.equal(h.simulated.snapshot().reserved,6);
});

test("a failed mirror burns confirmed quota and Firestore retries never call the authority twice",async()=>{
  const h=harness();
  h.faults({abort:true});
  const denied=h.attempt("quote:scope:failed");
  await assert.rejects(denied.reserve(2));
  await assert.rejects(denied.checkDispatch());
  assert.equal(h.read(),null);
  assert.equal(h.simulated.snapshot().reserved,2);
  h.faults({repeat:true});
  assert.deepEqual(await h.attempt("migrated:2").reserve(1),{utcDay:day,remaining:3});
  assert.equal(h.calls(),2);
  assert.equal(h.read().reserved,3);
  h.faults({loseAck:true});
  await assert.rejects(h.attempt("migrated:lost-mirror").reserve(1));
  assert.equal(h.read().reserved,4);
  await assert.rejects(h.attempt("migrated:lost-mirror").reserve(1));
  assert.equal(h.simulated.snapshot().reserved,4);
});

test("silent or timed-out authority responses fail closed even after a successful independent reservation",async()=>{
  const h=harness();
  const timeout=h.attempt("legacy:timeout",{...h.authority,reserve(request){
    assert.ok(h.authority.reserve(request));return new Promise(()=>{});
  }},10);
  await assert.rejects(timeout.reserve(1));
  await assert.rejects(timeout.checkDispatch());
  assert.equal(h.read(),null);
  assert.equal(h.simulated.snapshot().reserved,1);
  await assert.rejects(h.attempt("legacy:timeout").reserve(1));
  await assert.rejects(h.attempt("legacy:unavailable",{...h.authority,reserve(){throw Error("Synthetic outage");}}).reserve(1));
});

test("mismatched receipts and invalid amounts authorize no provider access",async()=>{
  const h=harness();
  for(const count of [-1,0,1.5,3,NaN,"1"])await assert.rejects(h.attempt("bad:amount").reserve(count));
  assert.equal(h.calls(),0);
  const invalid=h.attempt("legacy:changed",{...h.authority,reserve(request){
    return {...h.authority.reserve(request),attemptId:"different"};
  }});
  await assert.rejects(invalid.reserve(1));
  await assert.rejects(invalid.checkDispatch());
  assert.equal(h.read(),null);
  assert.equal(h.simulated.snapshot().reserved,1);
});

test("older-day reserves do not permit post-midnight dispatch or replay",async()=>{
  const h=harness(),old=h.attempt("legacy:day-1");
  await old.reserve(2);
  h.clock(midnight,midnight);
  await assert.rejects(old.checkDispatch());
  await assert.rejects(h.attempt("legacy:day-1").reserve(2));
  assert.deepEqual(await h.attempt("legacy:day-2").reserve(2),{utcDay:"2026-11-24",remaining:4});
});

test("worker and independent clock disagreement and rollback deny rather than reset quota",async()=>{
  const h=harness(),old=h.attempt("quote:scope:clock");
  await old.reserve(1);
  h.clock(midnight-500,midnight);
  await assert.rejects(old.checkDispatch());
  await assert.rejects(h.attempt("legacy:skew").reserve(1));
  h.clock(midnight+1,midnight-2000);
  await assert.rejects(h.attempt("legacy:forward").reserve(1));
  h.clock(midnight-2000,midnight+1);
  await assert.rejects(old.checkDispatch());
});

test("authority delay crossing midnight spends the old-day slots without dispatch or automatic new-day reserve",async()=>{
  const h=harness();
  const delayed=h.attempt("legacy:delayed",{...h.authority,reserve(request){
    const receipt=h.authority.reserve(request);
    h.clock(midnight+1);
    return receipt;
  }});
  await assert.rejects(delayed.reserve(2));
  await assert.rejects(delayed.checkDispatch());
  assert.equal(h.calls(),1);
  assert.equal(h.read(),null);
  assert.deepEqual(h.simulated.snapshot(),{utcDay:day,reserved:2,identities:1});
});

test("malformed, future-dated quota state and fake authority handles fail closed",async()=>{
  const h=harness();
  assert.throws(()=>makeProtectedQuotaAttempt({quotaAuthority:{},attemptId:"legacy:fake",getFirestore:()=>null}));
  for(const state of [
    {utcDay:day,reserved:-1,limit:6},{utcDay:day,reserved:1.5,limit:6},
    {utcDay:day,reserved:1,limit:7},{utcDay:"2026-11-24",reserved:1,limit:6},
    {utcDay:day,reserved:1,limit:6,lastReservedAt:new Date(midnight-50).toISOString()}
  ]){
    h.reset(state);
    await assert.rejects(h.attempt("legacy:malformed").reserve(1));
  }
  assert.equal(h.calls(),0);
});
