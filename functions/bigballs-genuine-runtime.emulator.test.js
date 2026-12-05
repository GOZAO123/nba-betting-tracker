"use strict";

const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { createHash, generateKeyPairSync, randomUUID, sign } = require("node:crypto");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createGenuineResearchRuntime, createGuardedRehearsalTransport, googleIdTokenVerifier } = require("./bigballs-genuine-runtime");
const { requiredNumbers, readActivation, createExecutionContext } = require("./bigballs-genuine-authority");
const { accountingRef, reserveAcquisition } = require("./mock-research-firestore");
const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");
const { requestPath } = require("./bigballs-transport");
const { measureFirestore } = require("./synthetic-bigballs-meter.cjs");

assert.match(process.env.FIRESTORE_EMULATOR_HOST || "", /^127\.0\.0\.1:[0-9]+$/);
const app = initializeApp({ projectId: "demo-nba-statistical-research" }, "genuine-composition-test");
const db = getFirestore(app, "genuine-composition-rehearsal");
after(() => deleteApp(app));
const hash = text => createHash("sha256").update(text).digest("hex");
const authority = db.doc("bigBallsGenuineRuntime/authority");
const rate = db.doc("mockResearchPersistence/bigballs-dispatch-rate");
const native = () => import("./research-models/tools/bigballs-backend-native.mjs");

function harness(time, { db: client = db, seed = randomUUID(), attempts = 0, external = 0, maxAdmissions = 2,
  observe, beforeResponse, enabled = () => true } = {}) {
  const base = time();
  const scope = {
    projectId: client.projectId, runtimePrincipal: "synthetic-runtime", schedulerSubject: "synthetic-subject",
    schedulerEmail: "synthetic-scheduler@example.test", audience: "https://scheduler-target.example.test/",
    release: hash("reviewed-release"), providerScope: hash("synthetic-account"), authorityId: hash("one-authority"),
    job: "synthetic-quarter-hour-job", secretBinding: "synthetic-unbound"
  };
  const makeRows = (label, count) => Array.from({ length: count }, (_, i) =>
    ({ id: hash(label + i), at: base - (i ? 70_000 + i : 1_000) }));
  const backend = makeRows("backend", attempts);
  const evidence = { datasetKind: "synthetic", through: base, sources: [
    { source: "backend", suspended: true, drained: true, complete: true, holdUntil: 0, attempts: backend, holds: [] },
    { source: "commissioning", suspended: true, drained: true, complete: true, holdUntil: 0, attempts: makeRows("carry-in", external), holds: [] },
    { source: "diagnostics", suspended: true, drained: true, complete: true, holdUntil: 0, attempts: [], holds: [] }
  ] };
  const proof = { type: "bigballs-activation-v1", ...scope, cutoverSha256: hash(JSON.stringify(evidence)),
    ownerApprovalSha256: hash("synthetic-approval"), legacySuspendedAndDrained: true, revocation: "durable-stop-and-retire",
    notBefore: base - 60_000, expiresAt: base + 6 * 3_600_000, maxAdmissions,
    profiles: ["box", "fixtures", "history", "profile", "roster", "teamHistory"], limits: requiredNumbers };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signed = value => {
    const raw = Buffer.from(JSON.stringify(value));
    return { keyId: "synthetic-key", payload: raw.toString("base64url"), signature: sign(null, raw, privateKey).toString("base64url") };
  };
  const envelope = signed(proof);
  const marker = {};
  const source = syntheticNativeSource({ now: time, seed, anchor: base, beforeResponse });
  const timestamp = () => Timestamp.fromMillis(time());
  const options = { db: client, scope, verifierKey: publicKey, keyId: "synthetic-key", now: time, ownerUid: seed,
    rehearsalCapability: marker, HttpsError, serverTimestamp: timestamp, loadNative: native, enabled, observe,
    syntheticFetch: source.offlineFetch, verifyRuntimeIdentity: () => ({ projectId:scope.projectId,
      principal:scope.runtimePrincipal, release:scope.release }), verifyIdToken(oidc, audience) {
      if (oidc === "untrusted") throw new Error();
      const cut = Math.floor(time() / 1000);
      return { aud: audience, iss: "https://accounts.google.com", sub: oidc === "wrong-sub" ? "other" : scope.schedulerSubject,
        email: scope.schedulerEmail, email_verified: true, iat: cut - (oidc === "expired" ? 600 : 1),
        exp: cut + (oidc === "expired" ? -1 : 600) };
    } };
  const runtime = createGenuineResearchRuntime(options);
  const event = () => ({ oidc: "synthetic", scheduledAt: time(), job: scope.job, envelope });
  const daily = accountingRef(db, "bigballs", new Date(base).toISOString().slice(0, 10));
  async function stage() {
    await authority.delete();
    await rate.set({ reservations: backend.filter(x => base - x.at < 65000).map(x => x.at) });
    await daily.set({ attempts });
    await runtime.stageRehearsal(marker, envelope, evidence);
  }
  return { runtime, options, event, stage, daily, source, marker, envelope, proof, signed, evidence, scope, publicKey };
}

test("authenticated genuine-shaped composition preserves carry-in, guards transport and runs warm at its finite ceiling", async () => {
  let time = Date.parse("2058-01-21T18:00:00Z");
  const meter = measureFirestore(db);
  const h = harness(() => time, { db: meter.db, attempts: 9, external: 2 });
  const base = time;
  await authority.delete();
  assert.equal((await createGenuineResearchRuntime({ ...h.options, enabled: undefined }).run(h.event())).status, "disabled");
  for (const oidc of [undefined, "untrusted", "wrong-sub", "expired"]) {
    await assert.rejects(h.runtime.run({ ...h.event(), oidc }), { code: "permission-denied" });
  }
  assert.equal((await h.runtime.run({ ...h.event(), job: "wrong-job" })).status, "invalid_invocation");
  await assert.rejects(createGenuineResearchRuntime({ ...h.options, verifyRuntimeIdentity: () => ({}) }).run(h.event()),
    { code: "permission-denied" });
  let providerVerifierCalled = false;
  const verify = googleIdTokenVerifier({ async verifyIdToken(options) {
    assert.deepEqual(options, { idToken:"synthetic", audience:h.scope.audience });
    providerVerifierCalled = true;
    return { getPayload:()=>h.options.verifyIdToken(options.idToken, options.audience) };
  } });
  assert.equal((await createGenuineResearchRuntime({ ...h.options, enabled:()=>false, verifyIdToken:verify }).run(h.event())).status,"disabled");
  assert.equal(providerVerifierCalled,true);
  const tampered = { ...h.envelope, payload: Buffer.from(JSON.stringify({ ...h.proof, maxAdmissions: 8 })).toString("base64url") };
  for (const envelope of [tampered, h.signed({ ...h.proof, release: hash("other-release") }),
    h.signed({ ...h.proof, projectId: "another-project" }), h.signed({ ...h.proof, authorityId: "other" }),
    h.signed({ ...h.proof, providerScope: "other" }), h.signed({ ...h.proof, expiresAt: time - 1 })]) {
    assert.equal((await h.runtime.run({ ...h.event(), envelope })).status, "activation_unavailable");
  }
  await assert.rejects(h.runtime.stageRehearsal(h.marker, h.envelope, { ...h.evidence, sources: h.evidence.sources.slice(1) }),
    { code: "failed-precondition" });
  await h.stage();
  await assert.rejects(h.runtime.stageRehearsal(h.marker, h.envelope, h.evidence), { code: "already-exists" });
  await assert.rejects(db.runTransaction(transaction => reserveAcquisition({ db, transaction, kind: "bigballs", time,
    serverTimestamp: h.options.serverTimestamp, rateControlled: true })), { code: "permission-denied" });
  assert.equal((await h.daily.get()).get("attempts"), 11);
  assert.deepEqual((await rate.get()).get("reservations"), [base - 1000, base - 1000]);

  assert.equal((await h.runtime.inspectRehearsalShutdown(h.marker)).action,"none");
  const before = meter.counts();
  const first = await h.runtime.run(h.event());
  assert.equal(first.status, "ran");
  assert.equal(first.outcome.acquisition.committedReservations, 1);
  assert.equal(h.source.counts.size, 1);
  assert.equal((await h.daily.get()).get("attempts"), 12);
  assert.equal((await h.daily.get()).get("carryIn"), 2);
  assert.equal((await h.runtime.run(h.event())).status, "duplicate");
  const firstState = (await h.daily.get()).data();

  time += 60 * 60_000;
  const group = h.source.groups[0];
  const profiles = [{ type:"fixtures", date:"2058-01-21" }, { type:"fixtures", date:"2058-01-22" },
    { type:"roster", teamId:group.teamId, offset:0 }, { type:"roster", teamId:group.away.id, offset:0 },
    { type:"profile", playerId:h.source.playerId }, { type:"history", playerId:h.source.playerId, season:group.upcoming.season },
    { type:"teamHistory", teamId:group.teamId, season:group.upcoming.season },
    ...group.historical.map(row=>({type:"box",matchId:row.id}))];
  const batch = db.batch();
  for (const profile of profiles) {
    const old = await h.source.transport(profile, randomUUID());
    batch.set(db.collection("bigBallsResearchEvidence").doc(hash(requestPath(profile))), {
      datasetKind:"synthetic", state:"ready", payload:JSON.stringify(old)
    }, { merge:true });
  }
  await batch.commit();
  const wireBefore = [...h.source.counts.values()].reduce((a,b)=>a+b,0);
  const warm = await h.runtime.run(h.event());
  assert.equal(warm.status,"ran");
  assert.equal(warm.outcome.forecasts.length,1);
  assert.equal(warm.outcome.forecasts[0].markets.length,8);
  assert.equal(warm.outcome.acquisition.committedReservations,0);
  assert.equal([...h.source.counts.values()].reduce((a,b)=>a+b,0), wireBefore);
  assert.equal(warm.shutdownRequired,true);
  assert.deepEqual(await h.runtime.inspectRehearsalShutdown(h.marker),{action:"pause", job:h.scope.job});
  time += 15*60_000;
  const frozen = await db.collection("bigBallsResearchPersistence").doc(hash("prospective:" + h.options.ownerUid)).collection("forecasts").get();
  const forecast = frozen.docs[0];
  assert.equal((await h.runtime.run(h.event())).status,"finite_budget");
  assert.equal((await forecast.ref.get()).get("nativePayload"),forecast.get("nativePayload"));
  time = base + 7*3_600_000;
  assert.equal((await h.runtime.run(h.event())).status,"activation_unavailable");
  assert.deepEqual((await h.daily.get()).data(),firstState);
  const after = meter.counts();
  console.log("Integrated genuine-shaped commissioning", JSON.stringify({ coldReservations:1, warmReservations:0,
    warmForecasts:1, markets:8, ceiling:12, carryIn:2, shutdownRequested:true,
    reads:after.documentReads-before.documentReads, writes:after.committedWrites-before.committedWrites }));
});

test("reservation cannot be sent directly or after stop or expiry of either joint lease", async () => {
  let time = Date.parse("2059-02-01T04:00:00Z");
  let h;
  let once = false;
  h = harness(() => time, { maxAdmissions: 4, async observe(stage) {
    if (stage !== "after_reservation" || once) return;
    once = true;
    const state = await authority.get();
    const authenticated = readActivation(h.envelope, { publicKey:h.publicKey,keyId:"synthetic-key",scope:h.scope }, time);
    const context = createExecutionContext({ db, proof:authenticated, operation:state.get("operation"),
      coordinator:state.get("coordinator"), now:()=>time, elapsedAllowed:()=>true, rehearsal:true });
    const discovery = db.collection("bigBallsResearchPersistence").doc(hash("prospective:" + h.options.ownerUid))
      .collection("control").doc("discovery");
    context.attachDiscovery(discovery,(await discovery.get()).get("token"));
    const direct = createGuardedRehearsalTransport({ db, context, now:()=>time,
      serverTimestamp:h.options.serverTimestamp, syntheticFetch:()=>assert.fail("Direct transport dispatched") });
    await assert.rejects(direct({ type:"fixtures", date:"2059-02-01" }, randomUUID()),{code:"permission-denied"});

    const reserved = (await h.daily.collection("attempts").get()).docs[0];
    const original = reserved.data();
    await reserved.ref.update({ state:"dispatch_intent", operation:"replacement-token" });
    await assert.rejects(direct({ type:"fixtures", date:"2059-02-01" }, reserved.id),{code:"permission-denied"});
    await reserved.ref.set(original);
    await authority.update({ operationalEnd:time });
    await assert.rejects(context.check(null),{code:"aborted"});
    await authority.update({ operationalEnd:time+10_000, coordinatorEnd:time });
    await assert.rejects(context.check(null),{code:"aborted"});
    await authority.update({ coordinatorEnd:time+10_000 });
    await h.runtime.setRehearsalStop(h.marker,true);
    await assert.rejects(context.check(null),{code:"aborted"});
  } });
  await h.stage();
  assert.equal((await h.runtime.run(h.event())).status,"interrupted");
  assert.equal(h.source.counts.size,0);
  assert.equal((await h.daily.get()).get("attempts"),1);
  const attempt = (await h.daily.collection("attempts").get()).docs[0];
  assert.equal(attempt.get("state"),"reserved");
  time += 15*60_000;
  const stopped = await h.runtime.run(h.event());
  assert.equal(stopped.status,"authority_unavailable");
  assert.equal(stopped.shutdownRequired,true);
  assert.equal((await h.daily.get()).get("attempts"),1);
});

test("fresh subprocess recovers joint admission and never replays an ambiguous wire request", async t => {
  const { fork } = require("node:child_process");
  const { join } = require("node:path");
  const { once } = require("node:events");
  const childPath = join(__dirname, "synthetic-bigballs-genuine-child.cjs");
  for (const [i, barrier] of ["after_joint_admission", "during_wire"].entries()) await t.test(barrier, { timeout:45_000 }, async () => {
    const base=Date.parse("2060-01-21T23:45:00Z")+i*2*86_400_000;
    const h=harness(()=>base,{maxAdmissions:4});
    await h.stage();
    const publicKey=h.publicKey.export({type:"spki",format:"pem"});
    const childFor=(time, stage)=>fork(childPath, [Buffer.from(JSON.stringify({time, barrier:stage, anchor:base,
      scope:h.scope, ownerUid:h.options.ownerUid, publicKey, envelope:h.envelope})).toString("base64url")],
      {stdio:["ignore","ignore","inherit","ipc"]});
    const message = child => new Promise((resolve,reject) => {
      const timer=setTimeout(()=>{child.kill();reject(new Error("Rehearsal barrier timed out"));},35_000);
      child.once("message",m=>{clearTimeout(timer);resolve(m);});
      child.once("error",e=>{clearTimeout(timer);reject(e);});
      child.once("exit",(code,signal)=>{clearTimeout(timer);reject(new Error("Unexpected child exit "+code+"/"+signal));});
    });
    const old=childFor(base,barrier);
    let next;
    try {
      const marker=await message(old);
      assert.equal(marker.stage,barrier);
      const died=once(old,"exit");
      old.kill("SIGKILL");
      await died;
      const before=(await h.daily.get()).data();
      const ambiguity=barrier==="during_wire";
      const attempt=await h.daily.collection("attempts").where("requestKey","==",hash(marker.targetPath)).get();
      assert.deepEqual(attempt.docs.map(d=>d.get("state")),ambiguity?["wire_admitted"]:[]);
      const cacheRef = db.collection("bigBallsResearchEvidence").doc(hash(requestPath({ type:"fixtures", date:new Date(base).toISOString().slice(0,10) })));
      const cachedBefore = (await cacheRef.get()).get("payload");
      next=childFor(base+900_000,"none");
      const finished=once(next,"exit");
      const result=await message(next);
      assert.deepEqual(await finished,[0,null]);
      assert.equal(result.status,"ran");
      assert.ok(result.totalDispatches>0);
      assert.equal(result.targetDispatches,ambiguity?0:1);
      assert.deepEqual((await h.daily.get()).data(),before);
      if (cachedBefore) assert.equal((await cacheRef.get()).get("payload"),cachedBefore);
      console.log("Integrated genuine restart", barrier, JSON.stringify({oldDayReservations:before.attempts,
        targetDispatchesOnRestart:result.targetDispatches,newDayReservations:result.reservations}));
    } finally {
      for(const child of [old,next]) if(child&&child.exitCode===null&&child.signalCode===null) child.kill();
    }
  });
});
