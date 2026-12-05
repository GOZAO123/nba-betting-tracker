"use strict";

const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { createHash, generateKeyPairSync, randomUUID, sign } = require("node:crypto");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createProductionHandler, productionScope } = require("./bigballs-production-entry");
const { createSchedulerLifecycle } = require("./bigballs-production-operator");
const { createGenuineResearchRuntime } = require("./bigballs-genuine-runtime");
const { readActivation, activationDigest, requiredNumbers } = require("./bigballs-genuine-authority");
const { accountingRef } = require("./mock-research-firestore");
const { requestPath } = require("./bigballs-transport");
const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");

const host = process.env.FIRESTORE_EMULATOR_HOST;
assert.match(host ?? "", /^127\.0\.0\.1:[0-9]+$/);
const app = initializeApp({ projectId:"demo-nba-statistical-research" }, "production-adapter-tests");
after(() => deleteApp(app));
const hash = value => createHash("sha256").update(value).digest("hex");

async function scenario(mode) {
  // A local transport facade presents production scope only to the application.
  // Its document references and transactions stay in the loopback emulator.
  process.env.FIRESTORE_EMULATOR_HOST = host;
  const local = getFirestore(app, "production-adapter-" + mode);
  local.settings({ host, ssl:false });
  const doc = local.doc("bigBallsGenuineRuntime/authority");
  const db = { projectId:"nba-betting-tracker-3979d", databaseId:"(default)" };
  for (const name of ["doc","collection","runTransaction","getAll","batch"]) db[name] = local[name].bind(local);
  delete process.env.FIRESTORE_EMULATOR_HOST;
  let time = Date.parse("2058-01-21T18:00:00Z");
  const now = () => time;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const env = {
    NBA_RESEARCH_ENABLED:"true", NBA_RESEARCH_SCHEDULER_SUBJECT:"123456789012345678901", NBA_RESEARCH_AUDIENCE:"https://synthetic.run.app",
    K_REVISION:"reviewed-revision", NBA_RESEARCH_APPROVED_REVISION:"reviewed-revision", NBA_RESEARCH_PROVIDER_SCOPE:hash("synthetic-provider"),
    NBA_RESEARCH_AUTHORITY:"synthetic-authority", NBA_RESEARCH_OWNER_UID:randomUUID(),
    NBA_RESEARCH_PUBLIC_KEY:Buffer.from(publicKey.export({ type:"spki", format:"pem" })).toString("base64"), NBA_RESEARCH_KEY_ID:"synthetic"
  };
  const scope = productionScope(env);
  const admin = createGenuineResearchRuntime({ db, scope, verifierKey:publicKey, keyId:"synthetic", now,
    ownerUid:env.NBA_RESEARCH_OWNER_UID, HttpsError, serverTimestamp:() => Timestamp.fromMillis(now()) });
  await doc.delete();
  const day = accountingRef(db, "bigballs", "2058-01-21");
  const rate = db.doc("mockResearchPersistence/bigballs-dispatch-rate");
  await day.set({ attempts:10 });
  await rate.set({ reservations:[] });
  const evidence = { datasetKind:"genuine", through:time, sources:["backend","commissioning","diagnostics"].map((source, i) => ({
    source, suspended:true, drained:true, complete:true, holdUntil:0, holds:[],
    attempts:Array.from({ length:i === 0 ? 10 : i === 1 ? (mode === "warm" ? 2 : 1) : 0 }, (_, j) => ({ id:hash(i + ":" + j), at:time - 70_000 - j }))
  })) };
  const signed = value => {
    const bytes = Buffer.from(JSON.stringify(value));
    return { keyId:"synthetic", payload:bytes.toString("base64url"), signature:sign(null, bytes, privateKey).toString("base64url") };
  };
  const proof = { type:"bigballs-activation-v1", ...scope, cutoverSha256:hash(JSON.stringify(evidence)),
    ownerApprovalSha256:hash("synthetic approval"), legacySuspendedAndDrained:true,
    revocation:"durable-stop-and-retire", notBefore:time - 1000, expiresAt:time + 2 * 60 * 60_000, maxAdmissions:2,
    limits:requiredNumbers, profiles:["fixtures","profile","roster","box","history","teamHistory"] };
  const envelope = signed(proof);
  const digest = activationDigest(readActivation(envelope, { scope, publicKey, keyId:"synthetic" }, time));
  const approval = signed({ type:"bigballs-start-v1", proofDigest:digest, ownerApprovalSha256:proof.ownerApprovalSha256,
    issuedAt:time, expiresAt:proof.expiresAt });
  const source = syntheticNativeSource({ now, seed:randomUUID(), anchor:time });
  let credentials = 0, wire = 0, identity = { projectId:scope.projectId, principal:scope.runtimePrincipal, release:scope.release };
  const options = { env, database:() => db, secretAttached:true, now,
    verifyRuntimeIdentity:() => identity,
    verifyIdToken(oidc, aud) {
      if (oidc === "invalid") throw new Error();
      const cut = Math.floor(time / 1000);
      return { aud:oidc === "wrong-aud" ? "https://wrong.run.app" : aud, iss:"https://accounts.google.com",
        sub:scope.schedulerSubject, email:scope.schedulerEmail, email_verified:true, iat:cut - 1, exp:cut + 60 };
    },
    readCredential() { credentials++; return "synthetic-placeholder"; },
    async requester(url, opts) {
      wire++;
      const attempts = await day.collection("attempts").where("state","==","wire_admitted").get();
      assert.equal(attempts.size, 1);
      if (mode === "hold") return { status:429, headers:{ get:() => "600" } };
      if (mode === "expiry") time += 21_000;
      if (mode === "stop") await admin.retire();
      if (mode === "replacement") await doc.update({ coordinator:"replacement" });
      return source.offlineFetch(url, opts);
    },
    loadNative:() => import("./research-models/tools/bigballs-backend-native.mjs") };
  async function invoke(patch = {}, values = {}) {
    const headers = { authorization:"Bearer synthetic", "x-cloudscheduler-scheduletime":new Date(time).toISOString(),
      "x-cloudscheduler-jobname":scope.job.split("/").at(-1), ...values };
    let status;
    const res = { set() {}, status(code) { status = code; return this; }, end() {} };
    await createProductionHandler({ ...options, ...patch })({ method:"POST", get:name => headers[name] }, res);
    return status;
  }
  assert.equal(await invoke({ secretAttached:false }),204);
  assert.equal(await invoke({ secretAttached:false }, { "x-cloudscheduler-jobname":scope.job,
    "x-cloudscheduler-scheduletime":new Date(time).toISOString().replace("Z","+00:00") }),204);
  assert.equal(await invoke({}, { "x-cloudscheduler-jobname":"another-job" }),403);
  assert.equal(await invoke({}, { authorization:null }),403);
  assert.equal(await invoke({}, { authorization:"Bearer invalid" }),403);
  assert.equal(await invoke({}, { authorization:"Bearer wrong-aud" }),403);
  const original = identity;
  for (const field of Object.keys(original)) {
    identity = { ...original, [field]:"wrong" };
    assert.equal(await invoke(),403);
  }
  identity = original;
  assert.equal(await invoke({ database:() => ({ ...db, databaseId:"genuine-composition-rehearsal" }) }),503);
  await assert.rejects(admin.provisionStopped(signed({ ...proof, databaseId:"other" }), evidence), { code:"failed-precondition" });
  await admin.provisionStopped(envelope, evidence);
  assert.equal((await day.get()).get("attempts"),mode === "warm" ? 12 : 11);
  await assert.rejects(admin.provisionStopped(envelope,evidence), { code:"already-exists" });
  assert.equal(await invoke(),204);
  assert.deepEqual([credentials,wire],[0,0]);
  await assert.rejects(admin.activateProvisioned(envelope), { code:"failed-precondition" });
  await admin.activateProvisioned(approval);
  await assert.rejects(admin.activateProvisioned(approval), { code:"failed-precondition" });
  if (mode === "warm") {
    const group = source.groups[0];
    const profiles = [{ type:"fixtures", date:"2058-01-21" }, { type:"fixtures", date:"2058-01-22" },
      { type:"roster", teamId:group.teamId }, { type:"roster", teamId:group.away.id },
      { type:"profile", playerId:source.playerId }, { type:"history", playerId:source.playerId, season:group.upcoming.season },
      { type:"teamHistory", teamId:group.teamId, season:group.upcoming.season },
      ...group.historical.map(row => ({ type:"box", matchId:row.id }))];
    const batch = db.batch();
    for (const profile of profiles) {
      const fixture = await source.transport(profile, randomUUID());
      fixture.meta.datasetKind = "genuine";
      batch.set(db.collection("bigBallsResearchEvidence").doc(hash(requestPath(profile))), {
        datasetKind:"genuine", state:"ready", payload:JSON.stringify(fixture)
      });
    }
    await batch.commit();
    assert.equal(await invoke(),204);
    assert.deepEqual([credentials,wire],[0,0]);
    assert.equal((await day.get()).get("attempts"),12);
    const forecasts = await db.collection("bigBallsResearchPersistence").doc(hash("prospective:" + env.NBA_RESEARCH_OWNER_UID))
      .collection("forecasts").get();
    assert.equal(forecasts.size,1);
    assert.equal(Object.keys(JSON.parse(forecasts.docs[0].get("nativePayload")).projection.markets).length,8);
    return;
  }
  assert.equal(await invoke(),204);
  assert.deepEqual([credentials,wire],[1,1]);
  assert.equal((await day.get()).get("attempts"),12);
  const attempts = await day.collection("attempts").get();
  assert.equal(attempts.size,1);
  assert.equal(attempts.docs[0].get("state"),mode === "hold" ? "rate_limited" : "wire_admitted");
  if (mode === "hold") assert.equal((await rate.get()).get("holdUntil") >= now() + 600_000,true);
  else {
    const cache = await db.collection("bigBallsResearchEvidence").doc(attempts.docs[0].get("requestKey")).get();
    assert.equal(cache.get("state"),"pending");
    assert.equal(cache.get("payload"),undefined);
  }
  time = proof.expiresAt + 15*60_000;
  assert.equal(await invoke(),204);
  assert.deepEqual([credentials,wire],[1,1]);
  assert.equal((await day.get()).get("attempts"),12);
  assert.deepEqual(await admin.inspectShutdown(),{ action:"pause", job:scope.job });
}

for (const mode of ["stop","expiry","replacement","hold","warm"]) {
  test("production HTTPS composition and charged evidence policy: " + mode, () => scenario(mode));
}

test("scheduler pause confirms exact job and detects failure or ambiguous writes", async () => {
  const scope = productionScope({ NBA_RESEARCH_AUDIENCE:"https://synthetic.run.app" });
  let state = "ENABLED", posts = 0, fail = false, foreign = false;
  const run = createSchedulerLifecycle({ scope, async request({ method, url }) {
    assert.equal(url, "https://cloudscheduler.googleapis.com/v1/" + scope.job + (method === "POST" ? ":pause" : ""));
    if (method === "POST") {
      posts++;
      if (!fail) state = "PAUSED";
      throw new Error("Ambiguous write");
    }
    return { data:{ name:foreign ? "other" : scope.job, state,
      httpTarget:{ uri:scope.audience, oidcToken:{ audience:scope.audience, serviceAccountEmail:scope.schedulerEmail } } } };
  } });
  const stop = { action:"pause", job:scope.job };
  assert.equal(await run(stop),"paused");
  assert.equal(await run(stop),"paused");
  assert.equal(posts,1);
  state = "ENABLED"; fail = true;
  await assert.rejects(run(stop),/unconfirmed/);
  foreign = true;
  await assert.rejects(run(stop),/mismatch/);
  assert.equal(posts,2);
});
