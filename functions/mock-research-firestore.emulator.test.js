"use strict";

const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { randomUUID } = require("node:crypto");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createMockResearchPersistence, reserveAcquisition } = require("./mock-research-firestore");
const { createMockProvider, createMockResearchAnalysis } = require("./mock-research-analysis");

const projectId = "demo-nba-statistical-research";
for (const name of ["FIRESTORE_EMULATOR_HOST", "FIREBASE_AUTH_EMULATOR_HOST", "NBA_TEST_FUNCTIONS_HOST"]) {
  assert.match(process.env[name] || "", /^(127\.0\.0\.1|localhost):[0-9]+$/);
}
const appA = initializeApp({ projectId }, "research-instance-a");
const appB = initializeApp({ projectId }, "research-instance-b");
const db = getFirestore(appA);
const secondDb = getFirestore(appB);
const serverTimestamp = FieldValue.serverTimestamp;
const accounting = (kind, day) => db.doc("mockResearchPersistence/accounting-" + kind + "-" + day);
const persistence = (options = {}) => createMockResearchPersistence({
  db, HttpsError, serverTimestamp, ownerUid: randomUUID(), ...options
});
after(() => Promise.all([deleteApp(appA), deleteApp(appB)]));

test("two Firebase service instances coalesce acquisition and preserve a forecast across service restart", async () => {
  const ownerUid = randomUUID();
  let time = Date.parse("2026-12-01T22:00:00Z");
  const now = () => time++;
  const mock = createMockProvider();
  const calls = [];
  const provider = {
    fixtures(input) { calls.push("fixtures"); return mock.fixtures(input); },
    history(input) { calls.push("history"); return mock.history(input); }
  };
  const make = client => createMockResearchAnalysis({ HttpsError, ownerUid, provider, now,
    enabled: () => true, store: persistence({ db: client, ownerUid, now }),
    loadRanker: async () => (await import("./research-models/research-candidate-ranking.mjs")).rankResearchCandidates
  });
  const request = { auth: { uid: ownerUid, token: { email_verified: true } }, data: { playerId: "demo-orbit" } };
  const [first, second] = await Promise.all([make(db)(request), make(secondDb)(request)]);
  assert.deepEqual(second, first);
  assert.equal(first.status, "ok");
  assert.equal(first.timing, "schedule_only");
  assert.equal(first.rows.length, 8);
  const restarted = persistence({ db: secondDb, ownerUid, now });
  assert.deepEqual(await make(secondDb)(request), first);
  const child = await promisify(execFile)(process.execPath, ["-e", `
    const { initializeApp, deleteApp } = require("firebase-admin/app");
    const { getFirestore, FieldValue } = require("firebase-admin/firestore");
    const { createMockResearchPersistence } = require("./mock-research-firestore");
    const app = initializeApp({ projectId: process.argv[1] });
    const store = createMockResearchPersistence({ db: getFirestore(app),
      ownerUid: process.argv[2], serverTimestamp: FieldValue.serverTimestamp });
    store.get(process.argv[3]).then(async record => {
      console.log(JSON.stringify(record.output));
      await deleteApp(app);
    }).catch(() => { process.exitCode = 1; });
  `, projectId, ownerUid, first.id], { cwd: __dirname, timeout: 10_000 });
  assert.deepEqual(JSON.parse(child.stdout), first);
  assert.deepEqual(calls, ["fixtures", "history"]);
  assert.equal((await accounting("mock", "2026-12-01").get()).get("attempts"), 2);
  assert.equal((await accounting("bigballs", "2026-12-01").get()).exists, false);
  const stored = await restarted.get(first.id);
  assert.equal(stored.input.historyByAthlete["demo-orbit"].length, 20);
  assert.equal(await restarted.create(first.id, stored), false);
  await assert.rejects(restarted.create(first.id, { ...stored, output: { ...first, cutoff: first.cutoff + 1 } }),
    { code: "already-exists" });
  await assert.rejects(restarted.create(first.id, { ...stored, datasetKind: "genuine" }), { code: "invalid-argument" });
  assert.deepEqual(await restarted.get(first.id), stored);
  assert.equal(await persistence().get(first.id), undefined);
  const forecasts = await db.collection("mockResearchPersistence").where("datasetKind", "==", "synthetic").get();
  const frozen = forecasts.docs.filter(doc => doc.id.startsWith("forecast-"));
  assert.equal(frozen.length, 1);
  assert.ok(frozen[0].get("createdAt").toMillis() > 0);
});

test("global Big Balls reservations admit attempt 900 once across clients and deny 901", async () => {
  const day = "2026-01-19";
  await accounting("bigballs", day).set({ kind: "bigballs", day, attempts: 898 });
  const reserve = client => client.runTransaction(transaction =>
    reserveAcquisition({ db: client, transaction, kind: "bigballs", time: Date.parse(day), serverTimestamp }));
  assert.equal(await reserve(db), true);
  assert.equal((await accounting("bigballs", day).get()).get("attempts"), 899);
  assert.deepEqual((await Promise.all([reserve(db), reserve(secondDb)])).sort(), [false, true]);
  assert.equal((await accounting("bigballs", day).get()).get("attempts"), 900);
  assert.equal(await reserve(secondDb), false);
  assert.equal((await accounting("mock", day).get()).exists, false);
});

test("durable cache hit is free and the attempt day changes at UTC midnight", async () => {
  const ownerUid = randomUUID();
  let time = Date.parse("2026-01-20T23:59:59.999Z");
  const now = () => time;
  const first = persistence({ ownerUid, now });
  const restarted = persistence({ db: secondDb, ownerUid, now });
  const fresh = value => value.observedAt === time;
  const load = () => ({ observedAt: time });
  assert.deepEqual(await first.acquire("history", fresh, load), load());
  assert.deepEqual(await restarted.acquire("history", fresh, () => assert.fail("cache missed")), load());
  assert.equal((await accounting("mock", "2026-01-20").get()).get("attempts"), 1);
  time++;
  assert.deepEqual(await restarted.acquire("history", fresh, load), load());
  assert.equal((await accounting("mock", "2026-01-21").get()).get("attempts"), 1);
});

test("failed and abandoned acquisitions stay charged and held for the rest of the UTC day", async () => {
  const ownerUid = randomUUID();
  let time = Date.parse("2026-01-22T00:00:00Z");
  const now = () => time;
  const first = persistence({ ownerUid, now });
  const restarted = persistence({ db: secondDb, ownerUid, now });
  const stale = () => false;
  await assert.rejects(first.acquire("fixtures", stale, () => { throw new Error("ambiguous mock failure"); }),
    /ambiguous mock failure/);
  await assert.rejects(restarted.acquire("fixtures", stale, () => assert.fail("ambiguous attempt retried")),
    { code: "failed-precondition" });
  let entered;
  const dispatched = new Promise(resolve => { entered = resolve; });
  let complete;
  const interrupted = first.acquire("history", stale, () => new Promise(resolve => {
    complete = resolve;
    entered();
  }));
  await dispatched;
  time += 26_000;
  await assert.rejects(restarted.acquire("history", stale, () => assert.fail("abandoned attempt retried")),
    { code: "failed-precondition" });
  assert.equal((await accounting("mock", "2026-01-22").get()).get("attempts"), 2);
  time = Date.parse("2026-01-23T00:00:00Z");
  await restarted.acquire("history", stale, () => ({ recovered: true }));
  complete({ recovered: false });
  await assert.rejects(interrupted, { code: "aborted" });
  assert.deepEqual(await restarted.acquire("history", () => true, () => assert.fail()), { recovered: true });
});

test("delay past a committed acquisition lease prevents dispatch while keeping the charge", async () => {
  const start = Date.parse("2026-01-24T00:00:00Z");
  const ownerUid = randomUUID();
  let clockReads = 0;
  const delayed = persistence({ ownerUid, now: () => clockReads++ === 0 ? start : start + 26_000 });
  await assert.rejects(delayed.acquire("fixtures", () => false, () => assert.fail("expired worker dispatched")),
    { code: "aborted" });
  const restarted = persistence({ db: secondDb, ownerUid, now: () => start + 26_000 });
  await assert.rejects(restarted.acquire("fixtures", () => false, () => assert.fail("expired reservation retried")),
    { code: "failed-precondition" });
  assert.equal((await accounting("mock", "2026-01-24").get()).get("attempts"), 1);
});

test("expired analysis leases can recover and old holders cannot freeze a forecast", async () => {
  let time = Date.parse("2026-01-25T00:00:00Z");
  const now = () => time;
  const ownerUid = randomUUID();
  const first = persistence({ ownerUid, now });
  const restarted = persistence({ db: secondDb, ownerUid, now });
  const key = "test-expired-analysis";
  const record = { datasetKind: "synthetic", input: { datasetKind: "synthetic" },
    output: { id: key, datasetKind: "synthetic", timing: "schedule_only", freshness: { deadline: time + 60_000 } } };
  await first.run(key, async token => {
    time += 26_000;
    await restarted.run(key, async newToken => {
      await assert.rejects(first.create(key, record, token), { code: "aborted" });
      assert.equal(await restarted.create(key, record, newToken), true);
    });
  });
  assert.deepEqual(await first.get(key), record);
});

test("Auth and Functions enforce verified owner; browser persistence writes are denied", async () => {
  const ownerUid = "step-77-emulator-owner";
  const email = "owner@example.test";
  const password = "synthetic-test-password";
  const auth = getAuth(appA);
  await auth.createUser({ uid: ownerUid, email, password });
  await auth.createUser({ email: "other@example.test", password, emailVerified: true });
  const signIn = async email => {
    const response = await fetch("http://" + process.env.FIREBASE_AUTH_EMULATOR_HOST +
      "/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, returnSecureToken: true })
    });
    assert.equal(response.status, 200);
    return (await response.json()).idToken;
  };
  const call = async token => {
    const response = await fetch("http://" + process.env.NBA_TEST_FUNCTIONS_HOST +
      "/" + projectId + "/europe-west1/researchAnalyzeMock", {
      method: "POST",
      headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
      body: JSON.stringify({ data: { playerId: "demo-orbit" } })
    });
    return response.json();
  };
  assert.equal((await call()).error?.status, "UNAUTHENTICATED");
  assert.equal((await call(await signIn("other@example.test"))).error?.status, "PERMISSION_DENIED");
  assert.equal((await call(await signIn(email))).error?.status, "PERMISSION_DENIED");
  await auth.updateUser(ownerUid, { emailVerified: true });
  const token = await signIn(email);
  const result = await call(token);
  assert.equal(result.result?.status, "ok", JSON.stringify(result.error));
  assert.equal(result.result.timing, "schedule_only");
  assert.equal(result.result.rows.length, 8);
  const stored = await persistence({ db: secondDb, ownerUid }).get(result.result.id);
  assert.deepEqual(stored.output, result.result);
  assert.equal(stored.input.historyByAthlete["demo-orbit"].length, 20);
  assert.deepEqual((await call(token)).result, result.result);
  const root = "http://" + process.env.FIRESTORE_EMULATOR_HOST +
    "/v1/projects/" + projectId + "/databases/(default)/documents/mockResearchPersistence/";
  const snapshots = await db.collection("mockResearchPersistence").get();
  for (const prefix of ["forecast-", "cache-", "accounting-"]) {
    const existing = snapshots.docs.find(doc => doc.id.startsWith(prefix));
    assert.ok(existing);
    for (const [method, id] of [["PATCH", "browser-insert-" + prefix], ["PATCH", existing.id], ["DELETE", existing.id]]) {
      const response = await fetch(root + id, { method,
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        ...(method === "PATCH" && { body: JSON.stringify({ fields: { attempt: { integerValue: "1" } } }) })
      });
      assert.equal(response.status, 403);
    }
  }
});
