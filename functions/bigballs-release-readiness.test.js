"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createProductionHandler, productionScope, runtimeIdentity } = require("./bigballs-production-entry");
const { createDeadlineReconciler, createSchedulerLifecycle } = require("./bigballs-production-operator");

function harness() {
  const start = Date.parse("2058-01-21T18:00:00Z");
  let time = start + 3000;
  const env = {
    NBA_RESEARCH_IDENTITY_PROBE:"true",
    NBA_RESEARCH_IDENTITY_PROBE_START_MS:String(start),
    NBA_RESEARCH_IDENTITY_PROBE_END_MS:String(start + 900_000),
    NBA_RESEARCH_IDENTITY_PROBE_SERVICE:"trustedbigballsresearch",
    NBA_RESEARCH_SCHEDULER_SUBJECT:"123456789012345678901",
    NBA_RESEARCH_AUDIENCE:"https://synthetic.run.app",
    K_SERVICE:"trustedbigballsresearch",
    K_REVISION:"trustedbigballsresearch-abc"
  };
  const scope = productionScope(env);
  const claims = { iss:"https://accounts.google.com", aud:scope.audience, sub:scope.schedulerSubject,
    email:scope.schedulerEmail, email_verified:true, iat:start/1000, exp:start/1000+60 };
  const identity = { projectId:scope.projectId, principal:scope.runtimePrincipal, service:env.K_SERVICE, release:env.K_REVISION };
  let forbidden = 0, verifications = 0, metadata = 0;
  const deny = () => { forbidden++; throw new Error("Protected dependency reached"); };
  const options = { env, secretAttached:false, now:() => time, database:deny, readCredential:deny, requester:deny, loadNative:deny,
    verifyIdToken() { verifications++; return claims; },
    verifyRuntimeIdentity() { metadata++; return identity; } };
  const headers = { authorization:"Bearer synthetic", "x-cloudscheduler-scheduletime":new Date(start).toISOString(),
    "x-cloudscheduler-jobname":scope.job.split("/").at(-1), "x-nba-probe-revision":env.K_REVISION };
  async function invoke(values = {}, patch = {}, rawHeaders) {
    const response = { statusCode:0, body:undefined, set() {}, status(code) { this.statusCode = code; return this; },
      end() {}, json(value) { this.body = value; } };
    const input = { ...headers, ...values };
    await createProductionHandler({ ...options, ...patch })({ method:"POST", get:name => input[name], rawHeaders }, response);
    assert.equal(forbidden,0);
    return [response.statusCode,response.body];
  }
  return { env, claims, identity, invoke, setTime:value => {time=value;}, start, counts:() => [verifications,metadata] };
}

test("identity-only entry verifies the signed identity and actual runtime scope with no protected dependencies", async () => {
  const h = harness();
  assert.deepEqual(await h.invoke(),[200,{ status:"identity_verified" }]);
  assert.deepEqual(h.counts(),[1,1]);
  h.env.NBA_RESEARCH_IDENTITY_PROBE = "false";
  assert.deepEqual(await h.invoke(),[204,undefined]);
  assert.deepEqual(h.counts(),[1,1]);
});

test("identity-only path rejects bad claims, metadata and ambiguous headers", async () => {
  const h = harness();
  for (const key of ["iss","aud","sub","email","email_verified","iat","exp"]) {
    const value = h.claims[key];
    h.claims[key] = null;
    assert.deepEqual(await h.invoke(),[403,undefined]);
    h.claims[key] = value;
  }
  assert.equal(h.counts()[1],0);
  for (const key of Object.keys(h.identity)) {
    const value = h.identity[key];
    h.identity[key] = "wrong";
    assert.deepEqual(await h.invoke(),[403,undefined]);
    h.identity[key] = value;
  }
  for (const header of [{ authorization:undefined }, { "x-serverless-authorization":"" },
    { "x-cloudscheduler-jobname":"another" }, { "x-cloudscheduler-scheduletime":"2058-01-21T17:45:00Z" },
    { "x-nba-probe-revision":"other-revision" }, { authorization:"Bearer abc, Bearer xyz" }]) {
    assert.deepEqual(await h.invoke(header),[403,undefined]);
  }
  assert.deepEqual(await h.invoke({}, {}, ["Authorization","Bearer first","authorization","Bearer second"]),[403,undefined]);
});

test("expired, contradictory and oversized probe windows remain closed without research fallback", async () => {
  const h = harness();
  assert.deepEqual(await h.invoke({}, { secretAttached:true }),[503,undefined]);
  h.env.NBA_RESEARCH_ENABLED = "true";
  assert.deepEqual(await h.invoke(),[503,undefined]);
  h.env.NBA_RESEARCH_ENABLED = "false";
  h.setTime(h.start + 900_000);
  assert.deepEqual(await h.invoke(),[503,undefined]);
  h.setTime(h.start - 1);
  assert.deepEqual(await h.invoke(),[503,undefined]);
  h.env.NBA_RESEARCH_IDENTITY_PROBE_START_MS = String(h.start - 1000);
  assert.deepEqual(await h.invoke(),[503,undefined]);
  assert.deepEqual(h.counts(),[0,0]);
  h.env.NBA_RESEARCH_IDENTITY_PROBE_START_MS = String(h.start);
  h.setTime(h.start + 4000);
  assert.deepEqual(await h.invoke({}, { verifyRuntimeIdentity() { h.setTime(h.start+900_000); return h.identity; } }),[503,undefined]);
});

test("metadata adapter obtains only exact workload values and separates runtime and revision", async () => {
  const calls = [];
  const identity = runtimeIdentity({ K_SERVICE:"worker", K_REVISION:"worker-1" }, async path => {
    calls.push(path);
    return path === "project/project-id" ? "project" : "principal";
  });
  assert.deepEqual(await identity(),{ projectId:"project", principal:"principal", service:"worker", release:"worker-1" });
  assert.deepEqual(calls,["project/project-id","instance/service-accounts/default/email"]);
});

test("deadline-only adapter skips early deliveries, pauses idempotently and flags missed-window recovery", async () => {
  const scope = productionScope({ NBA_RESEARCH_AUDIENCE:"https://synthetic.run.app" });
  const expected = "https://cloudscheduler.googleapis.com/v1/" + scope.job;
  let time = 1000, state = "ENABLED", posts = 0, reads = 0, fail = false, foreign = false;
  const pause = createSchedulerLifecycle({ scope, async request({ method,url }) {
    assert.equal(url, expected + (method === "POST" ? ":pause" : ""));
    if (method === "POST") { posts++; if (!fail) state = "PAUSED"; throw new Error("ambiguous response"); }
    reads++;
    return { data:{ name:foreign ? "other" : scope.job, state, httpTarget:{ uri:scope.audience,
      oidcToken:{ audience:scope.audience, serviceAccountEmail:scope.schedulerEmail } } } };
  } });
  const run = createDeadlineReconciler({ scope, pause, deadline:2000, now:() => time });
  assert.equal(await run(),"not_due");
  assert.deepEqual([reads,posts],[0,0]);
  time = 2000;
  assert.equal(await run(),"paused");
  assert.equal(await run(),"paused");
  assert.equal(posts,1);
  state = "ENABLED";
  time += 300_000;
  assert.equal(await run(),"paused_late");
  state = "ENABLED"; fail = true;
  await assert.rejects(run,/unconfirmed/);
  foreign = true;
  await assert.rejects(run,/mismatch/);
  assert.equal(posts,3);
  assert.throws(() => createDeadlineReconciler({ scope, pause, deadline:NaN }),/deadline/);
});
