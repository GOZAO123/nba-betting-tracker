"use strict";
const assert=require("node:assert/strict");
const {test}=require("node:test");
const {makeFixedOddsPapiRequest,isFixedOddsPapiTarget}=require("./offline-fixed-oddspapi-request");
const {makeOfflineFixedOriginOddsPapiTransport}=require("./manual-odds-fixed-transport");
const {makeBoundedJsonRequest}=require("./offline-bounded-json-request");
const {makeProtectedLegacyFeasibility}=require("./offline-protected-legacy-feasibility");
const {makeOfflineQuotaAuthority,makeProtectedQuotaAttempt}=require("./offline-protected-quota");
const {makeSimulatedQuotaAuthority}=require("./offline-quota-rehearsal-fixture");

const midnight=Date.parse("2026-11-24T00:00:00.000Z");
const market="https://api.oddspapi.io/v4/markets?language=en";
const owner={auth:{uid:"synthetic-owner",token:{email_verified:true}},data:{}};
const key="SYNTHETIC_TRANSPORT_TEST_ONLY";
const defer=()=>Promise.withResolvers();

function harness(){
  let worker=midnight-1000,authorityClock=worker,row=null,ids=0,keys=0,http=0,options;
  const sim=makeSimulatedQuotaAuthority({now:()=>authorityClock});
  const ref={path:"_internal/oddsPapiDailyDiagnosticBudget",get:async()=>snap()};
  const snap=()=>({exists:row!==null,data:()=>structuredClone(row)});
  const db={doc:()=>ref,async runTransaction(run){
    return run({get:async()=>snap(),set:(target,value)=>{assert.equal(target,ref);row=value;}});
  }};
  const quotaAuthority=makeOfflineQuotaAuthority({authority:sim.authority,timeoutMs:30});
  const adapters={enabled:true,ownerUid:owner.auth.uid,quotaAuthority,getFirestore:()=>db,
    readAttemptId:()=>String(++ids),getApiKey:()=>{keys++;return key;},
    fetchImpl:async(target,settings)=>{http++;options={target,settings};return Response.json([]);},
    now:()=>worker};
  const attempt=id=>makeProtectedQuotaAttempt({...adapters,attemptId:id});
  return {attempt,adapters,sim,counts:()=>[ids,keys,http],options:()=>options,
    clock:(tick,authority=tick)=>{worker=tick;authorityClock=authority;}};
}

test("fixed target allowlist rejects path, authority and query substitutions before credentials",async()=>{
  const h=harness();
  const read=makeBoundedJsonRequest({...h.adapters,timeoutMs:100,validateTarget:url=>isFixedOddsPapiTarget("catalogue",url)});
  for(const url of [
    ":",market.replace("https","http"),market.replace("api.oddspapi.io","other.invalid"),
    market.replace("api.oddspapi.io","a.api.oddspapi.io"),market.replace(".io",".io:444"),
    market.replace(".io",".io:443"),market.replace("api.oddspapi.io","person@api.oddspapi.io"),
    market.replace("/v4/","/v4/x/%2e%2e/"),market.replace("markets","%6darkets"),
    market+"&language=en",market.replace("=en","=fr"),market+"&apiKey=override",market+"#fragment"
  ])await assert.rejects(read(url,100));
  assert.deepEqual(h.counts(),[0,0,0]);
});

test("fixed profile sends exact GET URL, parameters and redirect option",async()=>{
  const h=harness();
  await makeFixedOddsPapiRequest("catalogue",h.adapters)();
  const {target,settings}=h.options();
  assert.equal(target,market+"&apiKey="+key);
  assert.equal(settings.method,"GET");
  assert.equal(settings.redirect,"error");
  assert.equal(settings.credentials,"omit");
});

test("one live quota attempt shares a single allowance across transport instances and rejects receipt reconstruction",async()=>{
  const h=harness(),attempt=h.attempt("legacy:unique");
  const opts={...h.adapters,claimDispatch:attempt.claimDispatch,checkCurrent:attempt.checkDispatch};
  const transport=()=>makeOfflineFixedOriginOddsPapiTransport(opts);
  await assert.rejects(transport().fetchOdds());
  assert.deepEqual(h.counts(),[0,0,0]);
  const raw=await attempt.reserve(1);
  assert.equal(raw.remaining,5);
  const results=await Promise.allSettled([transport().fetchOdds(),transport().fetchOdds()]);
  assert.equal(results.filter(x=>x.status==="fulfilled").length,1);
  await assert.rejects(h.attempt("legacy:unique").reserve(1));
  await assert.rejects(transport().fetchOdds());
  assert.deepEqual(h.counts(),[0,1,1]);
});

test("two reserved slots cap all worker transport dispatches, including an ambiguous failed send",async()=>{
  const h=harness(),attempt=h.attempt("quote:two");
  await attempt.reserve(2);
  let failed=0;
  const broken=makeFixedOddsPapiRequest("catalogue",{...h.adapters,claimDispatch:attempt.claimDispatch,
    checkCurrent:attempt.checkDispatch,async fetchImpl(){failed++;throw Error(key);}});
  await assert.rejects(broken());
  await makeFixedOddsPapiRequest("odds",{...h.adapters,claimDispatch:attempt.claimDispatch,
    checkCurrent:attempt.checkDispatch})();
  await assert.rejects(broken());
  assert.equal(failed,1);assert.deepEqual(h.counts(),[0,2,1]);
  assert.equal(h.sim.snapshot().reserved,2);
});

test("legacy feasibility keeps authentication, in-flight joining and cache hits upstream-free",async()=>{
  const h=harness();
  const run=makeProtectedLegacyFeasibility(h.adapters);
  await assert.rejects(run({data:{}}),{code:"permission-denied"});
  assert.deepEqual(h.counts(),[0,0,0]);
  const results=await Promise.all([run(owner),run(owner)]);
  assert.deepEqual(results.map(x=>x.requestsUsedOnThisClick),[1,0]);
  h.clock(midnight+20);
  const hit=await run(owner);
  assert.equal(hit.cached,true);assert.equal(hit.requestsUsedOnThisClick,0);
  assert.deepEqual(h.counts(),[1,1,1]);
});

test("disabled, missing or exhausted quota and ambiguous receipt never reach credentials",async()=>{
  const h=harness();
  for(const config of [{enabled:false},{quotaAuthority:null}]){
    await assert.rejects(makeProtectedLegacyFeasibility({...h.adapters,...config})(owner));
  }
  for(const label of ["one","two","three"])await h.attempt(label).reserve(2);
  await assert.rejects(makeProtectedLegacyFeasibility(h.adapters)(owner),{code:"unavailable"});
  const uncertain=makeOfflineQuotaAuthority({authority:{
    ...h.sim.authority,reserve(){return new Promise(()=>{});}
  },timeoutMs:5});
  await assert.rejects(makeProtectedLegacyFeasibility({...h.adapters,quotaAuthority:uncertain})(owner));
  assert.deepEqual(h.counts(),[2,0,0]);
});

test("independent day change and backward wall clock fence old reservations before credentials",async()=>{
  for(const [worker,authority] of [[midnight,midnight],[midnight-500,midnight],[midnight-2000,midnight-1000]]){
    const h=harness(),attempt=h.attempt("legacy:boundary");
    await attempt.reserve(1);
    h.clock(worker,authority);
    await assert.rejects(makeFixedOddsPapiRequest("odds",{...h.adapters,claimDispatch:attempt.claimDispatch,
      checkCurrent:attempt.checkDispatch})());
    assert.deepEqual(h.counts(),[0,0,0]);
  }
});

test("async gates cannot retrieve creds late or dispatch after generation change",async()=>{
  for(const deniedAt of [1,2]){
    const h=harness();
    let guards=0,elapsed=0;
    const run=makeFixedOddsPapiRequest("catalogue",{...h.adapters,getRemainingMs:()=>100,
      elapsedNow:()=>elapsed,async checkCurrent(){
        if(++guards===deniedAt){if(deniedAt===1)elapsed=35001;else throw Error("Synthetic stale generation");}
      }
    });
    await assert.rejects(run());
    assert.deepEqual(h.counts(),[0,deniedAt-1,0]);
  }
});

test("abort before dispatch does not start credential or HTTP work",async()=>{
  const h=harness(),controller=new AbortController(),started=defer(),gate=defer();
  const run=makeFixedOddsPapiRequest("catalogue",{...h.adapters,makeSignal:()=>controller.signal,
    async checkCurrent(){started.resolve();await gate.promise;}});
  const pending=assert.rejects(run());
  await started.promise;controller.abort();await pending;gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(h.counts(),[0,0,0]);
});

test("headers timeout aborts the injected HTTP signal and discards a late response",async()=>{
  const h=harness(),controller=new AbortController(),started=defer(),headers=defer(),cancelled=defer();
  let signal;
  const run=makeFixedOddsPapiRequest("catalogue",{...h.adapters,checkCurrent:async()=>{},
    makeSignal:()=>controller.signal,async fetchImpl(target,opts){
      signal=opts.signal;started.resolve();return headers.promise;
    }});
  const pending=assert.rejects(run());
  await started.promise;
  controller.abort();
  await pending;assert.equal(signal.aborted,true);
  headers.resolve({body:{cancel:()=>cancelled.resolve()}});
  await cancelled.promise;
});

test("response stream timeout cancels an unfinished body and releases its reader",async()=>{
  const h=harness(),controller=new AbortController(),bodyStarted=defer(),cancelled=defer();
  let released=0;
  const run=makeFixedOddsPapiRequest("odds",{...h.adapters,makeSignal:()=>controller.signal,
    checkCurrent:async()=>{},async fetchImpl(){
      return {ok:true,body:{getReader:()=>({
        read(){bodyStarted.resolve();return new Promise(()=>{});},
        cancel(){cancelled.resolve();return new Promise(()=>{});},
        releaseLock(){released++;}
      })}};
    }});
  const pending=assert.rejects(run());
  await bodyStarted.promise;controller.abort();await pending;await cancelled.promise;
  assert.equal(released,1);
});

test("wall or monotonic deadline expiry while reading prevents payload acceptance",async()=>{
  for(const clock of ["wall","elapsed"]){
    const h=harness();
    let elapsed=0,wall=100,reads=0,cancelled=0;
    const run=makeFixedOddsPapiRequest("odds",{...h.adapters,elapsedNow:()=>elapsed,getRemainingMs:()=>wall,
      async fetchImpl(){return {ok:true,body:{getReader:()=>({
        read(){reads++;if(clock==="wall")wall=0;else elapsed=35001;
          return {done:false,value:new TextEncoder().encode('{"late":true}')};},
        cancel(){cancelled++;},
        releaseLock(){}
      })}};}
    });
    await assert.rejects(run());
    assert.equal(reads,1);assert.equal(cancelled,1);
  }
});

test("redirect response, forged successful 3xx, oversized body and network failure stay sanitized",async()=>{
  for(const result of [
    ()=>new Response(null,{status:302}),
    ()=>({ok:true,status:302,body:{cancel(){}}}),
    ()=>({ok:true,redirected:true,body:{cancel(){}}}),
    ()=>new Response("{}",{headers:{"content-length":"999999999"}}),
    ()=>{throw Error(key);}
  ]){
    const h=harness();
    const run=makeOfflineFixedOriginOddsPapiTransport({...h.adapters,fetchImpl:async()=>result()});
    await assert.rejects(run.fetchOdds(),error=>!error.message.includes(key)&&/transport unavailable/.test(error.message));
  }
});


test("generation can advance during confirmed quota reservation without granting credentials",async()=>{
  const h=harness();
  let active=true;
  const quotaAuthority=makeOfflineQuotaAuthority({authority:{
    ...h.sim.authority,reserve(request){
      const receipt=h.sim.authority.reserve(request);
      active=false;
      return receipt;
    }
  }});
  const run=makeProtectedLegacyFeasibility({...h.adapters,quotaAuthority,async checkCurrent(){
    if(!active)throw Error("Synthetic stale generation");
  }});
  await assert.rejects(run(owner));
  assert.deepEqual(h.counts(),[1,0,0]);
  assert.equal(h.sim.snapshot().reserved,1);
});
