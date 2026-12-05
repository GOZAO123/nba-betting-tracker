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
  const call = async (token, callable = "researchAnalyzeMock", data = { playerId: "demo-orbit" }) => {
    const response = await fetch("http://" + process.env.NBA_TEST_FUNCTIONS_HOST +
      "/" + projectId + "/europe-west1/" + callable, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
      body: JSON.stringify({ data })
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
  assert.equal((await call(token, "researchAnalyzeGenuine", {})).error?.status, "FAILED_PRECONDITION");
  assert.equal((await call(token, "researchReviewGenuine", {})).error?.status, "FAILED_PRECONDITION");
  const invokeReview = token => call(token, "researchReviewMock", {});
  assert.equal((await invokeReview()).error?.status, "UNAUTHENTICATED");
  assert.equal((await invokeReview(await signIn("other@example.test"))).error?.status, "PERMISSION_DENIED");
  assert.equal((await invokeReview(token)).result?.status, "waiting");
  const harness = await reviewHarness(ownerUid);
  const started = Date.now() - 3 * 24 * 3_600_000;
  const admission = new Date(Math.floor(started / 86_400_000) * 86_400_000 + 22 * 3_600_000).toISOString();
  const due = await harness.forecast(admission);
  const reviewed = (await invokeReview(token)).result;
  assert.equal(reviewed?.status, "partial");
  assert.equal(reviewed.newlyReconciled, 1);
  assert.equal(reviewed.items[0].forecastId, due.output.id);
  assert.equal(reviewed.evaluation.scheduleOnly.eligibleMarkets, 8);
  assert.equal(reviewed.evaluation.timingQualified.forecasts, 0);
  assert.equal((await invokeReview(token)).result?.alreadyReviewed, 1);
  const reviewRoot = (await db.collection("mockResearchPersistence").get()).docs.filter(doc => doc.id.startsWith("review-"));
  const outcomeDocs = (await Promise.all(reviewRoot.map(doc => doc.ref.collection("outcomes").limit(1).get())))
    .flatMap(query => query.docs);
  assert.equal(outcomeDocs.length, 1);
  const root = "http://" + process.env.FIRESTORE_EMULATOR_HOST +
    "/v1/projects/" + projectId + "/databases/(default)/documents/mockResearchPersistence/";
  const snapshots = await db.collection("mockResearchPersistence").get();
  for (const path of ["bigBallsUnattended/authority", "bigBallsGenuineRuntime/authority", "bigBallsGenuineRuntimeDays/browser-insert", "bigBallsTrustedRuntime/genuine-readiness",
    "bigBallsTrustedRuntime/synthetic-commissioning", "bigBallsTrustedRuntimeDays/browser-insert", "bigBallsResearchEvidence/client-insert",
    "bigBallsResearchPersistence/client-owner/forecasts/client-insert",
    "bigBallsResearchPersistence/client-owner/outcomes/client-insert"]) {
    const response = await fetch(root.replace(/mockResearchPersistence\/$/, "") + path, { method: "PATCH",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ fields: { state: { stringValue: "forged" } } })
    });
    assert.equal(response.status, 403);
  }
  for (const outcome of outcomeDocs) {
    for (const [method, path] of [["PATCH", outcome.ref.path], ["DELETE", outcome.ref.path],
      ["PATCH", outcome.ref.parent.path + "/new-browser-outcome"]]) {
      const response = await fetch(root.replace(/mockResearchPersistence\/$/, "") + path, { method,
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        ...(method === "PATCH" && { body: JSON.stringify({ fields: { attempts: { integerValue: "1" } } }) })
      });
      assert.equal(response.status, 403);
    }
  }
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

const { createMockCompletedGames, createMockCompletionProvider } = require("./mock-completed-games");
const loadCompletionModels = async () => Object.assign({},
  await import("./research-models/chronological-evaluation.mjs"),
  await import("./research-models/chronological-evaluation-metrics.mjs"),
  await import("./research-models/probability-evaluation-metrics.mjs"));

async function reviewHarness(ownerUid = randomUUID()) {
  const auth = { uid: ownerUid, token: { email_verified: true } };
  let time = Date.parse("2026-12-07T22:00:00Z");
  const now = () => time++;
  const store = persistence({ ownerUid, now });
  const review = options => createMockCompletedGames({
    HttpsError, ownerUid, now, store, enabled: () => true, loadModels: loadCompletionModels, ...options
  });
  const analyze = createMockResearchAnalysis({ HttpsError, ownerUid, enabled: () => true, store, now,
    loadRanker: async () => (await import("./research-models/research-candidate-ranking.mjs")).rankResearchCandidates });
  async function forecast(admission) {
    time = Date.parse(admission);
    const output = await analyze({ auth, data: { playerId: "demo-orbit" } });
    assert.equal(output.status, "ok");
    return store.get(output.id);
  }
  return { ownerUid, now, store, review, forecast, setTime: value => { time = Date.parse(value); }, request: { auth, data: {} } };
}

test("completed-game review groups players, writes once across clients, and survives a fresh Node process", async () => {
  const h = await reviewHarness();
  const frozen = await h.forecast("2026-12-07T22:00:00Z");
  const key = frozen.output.id;
  const second = structuredClone(frozen);
  const fixture = second.output.fixture;
  fixture.playerId = "demo-satellite";
  fixture.playerTeamId = fixture.awayTeamId;
  second.output.id = "synthetic:" + fixture.id + ":" + fixture.playerId;
  second.output.playerLabel = "Synthetic satellite";
  for (const row of second.output.rows) Object.assign(row.target, {
    athleteId: fixture.playerId, teamId: fixture.awayTeamId, opponentId: fixture.homeTeamId
  });
  await h.store.run(second.output.id, token => h.store.create(second.output.id, second, token));

  // Simulate a forecast from before the pending queue existed.
  const migrate = (await db.collectionGroup("pending").where("key", "==", key).get()).docs;
  assert.equal(migrate.length, 1);
  await migrate[0].ref.delete();

  h.setTime("2026-12-08T03:00:00Z");
  const base = createMockCompletionProvider();
  const calls = [];
  const provider = {
    lifecycle(...args) { calls.push("lifecycle"); return base.lifecycle(...args); },
    box(event) { calls.push("box"); return base.box(event); }
  };
  const shared = persistence({ db: secondDb, ownerUid: h.ownerUid, now: h.now });
  const [a, b] = await Promise.all([h.review({ provider })(h.request), h.review({ store: shared, provider })(h.request)]);
  assert.equal(a.newlyReconciled + b.newlyReconciled, 2);
  assert.deepEqual(calls, ["lifecycle", "box"]);
  for (const result of [a, b]) {
    assert.equal(result.evaluation.scheduleOnly.distinctGames, 1);
    assert.equal(result.evaluation.scheduleOnly.distinctPlayers, 2);
    assert.equal(result.evaluation.scheduleOnly.eligibleMarkets, 16);
    assert.equal(result.evaluation.scheduleOnly.markets.PTS.point.status, "insufficient");
    assert.equal(result.evaluation.timingQualified.forecasts, 0);
  }
  assert.equal((await accounting("mock", "2026-12-08").get()).get("attempts"), 2);
  const repeat = await h.review({ provider })(h.request);
  assert.equal(repeat.alreadyReviewed, 2);
  assert.equal(repeat.newlyReconciled, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(await shared.get(key), frozen);
  const saved = repeat.items.find(item => item.forecastId === key);
  const { persisted, ...result } = saved;
  assert.equal(persisted, true);
  assert.match(saved.forecastSha256, /^[0-9a-f]{64}$/);
  await assert.rejects(shared.completeReview(key, saved.forecastSha256, { ...result, status: "dnp" }),
    { code: "already-exists" });
  await assert.rejects(shared.completeReview(key, saved.forecastSha256, { ...result, datasetKind: "genuine" }),
    { code: "failed-precondition" });
  const child = await promisify(execFile)(process.execPath, ["-e", `
    const { initializeApp, deleteApp } = require("firebase-admin/app");
    const { getFirestore } = require("firebase-admin/firestore");
    const { createMockResearchPersistence } = require("./mock-research-firestore");
    const app = initializeApp({ projectId: process.argv[1] });
    createMockResearchPersistence({ db: getFirestore(app), ownerUid: process.argv[2] }).recentOutcomes()
      .then(async records => { console.log(JSON.stringify(records)); await deleteApp(app); })
      .catch(() => { process.exitCode = 1; });
  `, projectId, h.ownerUid], { cwd: __dirname, timeout: 10_000 });
  assert.equal(JSON.parse(child.stdout).length, 2);
});

test("review guards and unresolved evidence preserve partial completion across fixtures", async () => {
  const h = await reviewHarness();
  assert.equal((await h.review()(h.request)).status, "empty");
  const first = await h.forecast("2026-12-09T22:00:00Z");
  assert.equal((await h.review()(h.request)).status, "waiting");
  const second = await h.forecast("2026-12-10T03:00:00Z");
  h.setTime("2026-12-10T10:00:00Z");
  const disabled = h.review({ enabled: () => false });
  await assert.rejects(disabled({ ...h.request, auth: null }), { code: "unauthenticated" });
  await assert.rejects(disabled({ ...h.request, auth: { ...h.request.auth, uid: "other" } }), { code: "permission-denied" });
  await assert.rejects(disabled(h.request), { code: "failed-precondition" });
  await assert.rejects(h.review()({ ...h.request, data: { fixture: "forged" } }), { code: "invalid-argument" });
  const base = createMockCompletionProvider();
  await h.forecast("2026-12-10T10:00:00Z");
  const result = await h.review({ provider: { lifecycle: base.lifecycle,
    box: event => event.id === first.output.fixture.id ? null : base.box(event) } })(h.request);
  assert.equal(result.status, "partial");
  assert.equal(result.newlyReconciled, 1);
  assert.equal(result.unresolved, 1);
  assert.deepEqual(result.pending, { dueRemaining: false, waiting: true, discoveryPending: false });
  const deferred = await h.review()(h.request);
  assert.equal(deferred.status, "partial");
  assert.equal(deferred.alreadyReviewed, 1);
  assert.equal(deferred.unresolved, 0);
  assert.equal(deferred.pending.waiting, true);
  assert.equal(result.items.find(item => item.forecastId === first.output.id).status, "missing_box");
  assert.equal(result.items.find(item => item.forecastId === second.output.id).status, "played");
  const counter = accounting("mock", "2026-12-10");
  const attempts = (await counter.get()).get("attempts");
  h.setTime("2026-12-10T10:06:00Z");
  const resumed = await h.review({ provider: {
    lifecycle: () => assert.fail("Completed lifecycle cache missed"), box: base.box
  } })(h.request);
  assert.equal(resumed.status, "partial");
  assert.equal(resumed.pending.waiting, true);
  assert.equal(resumed.newlyReconciled, 1);
  assert.equal(resumed.alreadyReviewed, 1);
  assert.equal((await counter.get()).get("attempts"), attempts + 1);
});

test("review resolves DNP and cancellations; postponed, unfinished and contradictory evidence stay unscored", async t => {
  const base = createMockCompletionProvider();
  for (const [name, status, persist, change] of [
    ["DNP", "dnp", true, box => ({ ...box.players[0], participation: "dnp", stats: null })],
    ["inactive", "dnp", true, box => ({ ...box.players[0], participation: "inactive", stats: null })],
    ["unverified", "unverified_participation", false, box => ({ ...box.players[0], participation: "unknown" })],
    ["missing_player", "missing_player", false, box => ({ ...box.players[0], athleteId: "demo-other" })],
    ["wrong_team", "identity_mismatch", false, box => ({ ...box.players[0], teamId: "demo-other" })],
    ["invalid_stats", "invalid_statistics", false, box => ({ ...box.players[0], stats: { ...box.players[0].stats, "3PT": 20 } })],
    ["missing_stats", "partial_statistics", false, box => ({ ...box.players[0], stats: { ...box.players[0].stats, REB: null } })],
    ["postponed", "postponed", false, null],
    ["cancelled", "cancelled", true, null],
    ["scheduled", "incomplete", false, null],
    ["wrong_fixture", "identity_mismatch", false, null],
    ["genuine", "evidence_unavailable", false, null],
    ["ambiguous", "evidence_unavailable", false, null]
  ]) await t.test(name, async () => {
    const h = await reviewHarness();
    await h.forecast("2026-12-11T22:00:00Z");
    h.setTime("2026-12-12T03:00:00Z");
    let lifecycleCalls = 0;
    let boxCalls = 0;
    const provider = {
      lifecycle(...args) {
        lifecycleCalls++;
        if (name === "ambiguous") throw new Error("Mock response interrupted");
        const response = base.lifecycle(...args);
        if (name === "genuine") return { ...response, datasetKind: "genuine" };
        if (name === "wrong_fixture") return { ...response, event: { ...response.event, id: "different" } };
        if (!change) response.event.status = name;
        return response;
      },
      box(event) {
        boxCalls++;
        const response = base.box(event);
        response.players = [change(response)];
        return response;
      }
    };
    const counter = accounting("mock", "2026-12-12");
    const before = (await counter.get()).get("attempts") ?? 0;
    const reviewed = await h.review({ provider })(h.request);
    const [item] = reviewed.items;
    assert.equal(item.status, status);
    assert.equal(item.persisted, persist);
    assert.equal(reviewed.evaluation.timingQualified.eligibleMarkets, 0);
    assert.equal(reviewed.evaluation.scheduleOnly.eligibleMarkets, name === "missing_stats" ? 4 : 0);
    assert.equal((await counter.get()).get("attempts"), before + 1 + Number(Boolean(change)));
    assert.equal(boxCalls, Number(Boolean(change)));
    if (name === "ambiguous" || name === "genuine") {
      h.setTime("2026-12-12T03:06:00Z");
      const repeated = await h.review({ provider })(h.request);
      assert.equal(repeated.items[0].status, "evidence_unavailable");
      assert.equal(lifecycleCalls, 1);
      assert.equal((await counter.get()).get("attempts"), before + 1);
    }
  });
});

test("the bounded batch reports additional due work and pending legacy discovery", async () => {
  const h = await reviewHarness();
  const frozen = await h.forecast("2026-12-13T22:00:00Z");
  for (let index = 0; index < 12; index++) {
    const copied = structuredClone(frozen);
    const { fixture, rows } = copied.output;
    fixture.playerId = "demo-extra-" + index;
    copied.output.id = "synthetic:" + fixture.id + ":" + fixture.playerId;
    for (const row of rows) row.target.athleteId = fixture.playerId;
    await h.store.run(copied.output.id, token => h.store.create(copied.output.id, copied, token));
  }
  h.setTime("2026-12-14T03:00:00Z");
  const result = await h.review()(h.request);
  assert.equal(result.status, "partial");
  assert.equal(result.items.length, 12);
  assert.deepEqual(result.pending, { dueRemaining: true, waiting: true, discoveryPending: true });
});

test("shared budget preserves the saved game and leaves a delayed second game due", async () => {
  const h = await reviewHarness();
  const first = await h.forecast("2026-12-15T22:00:00Z");
  const second = await h.forecast("2026-12-16T03:00:00Z");
  h.setTime("2026-12-16T10:00:00Z");
  let elapsed = 0;
  const base = createMockCompletionProvider();
  const boxes = [];
  const counter = accounting("mock", "2026-12-16");
  const before = (await counter.get()).get("attempts");
  const result = await h.review({ budgetNow: () => elapsed, provider: {
    lifecycle(fixture, asOf) {
      if (fixture.id === second.output.fixture.id) elapsed = 17_500;
      return base.lifecycle(fixture, asOf);
    },
    box(event) { boxes.push(event.id); return base.box(event); }
  } })(h.request);
  assert.equal(result.status, "partial");
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.newlyReconciled, 1);
  assert.equal(result.unresolved, 0);
  assert.equal(result.pending.dueRemaining, true);
  assert.deepEqual(boxes, [first.output.fixture.id]);
  assert.equal((await counter.get()).get("attempts"), before + 3);
  assert.equal((await h.store.recentOutcomes()).length, 1);
  const resumed = await h.review()(h.request);
  assert.equal(resumed.newlyReconciled, 1);
  assert.equal(resumed.alreadyReviewed, 1);
  assert.equal(resumed.pending.dueRemaining, false);
  assert.equal((await counter.get()).get("attempts"), before + 4);
});

test("acquisition budget stops lease polling and prevents late dispatch after reservation", async () => {
  const now = () => Date.parse("2026-12-17T03:00:00Z");
  const ownerUid = randomUUID();
  const first = persistence({ ownerUid, now });
  const second = persistence({ db: secondDb, ownerUid, now });
  const counter = accounting("mock", "2026-12-17");
  let entered;
  const inFlight = new Promise(resolve => { entered = resolve; });
  let finish;
  const holder = first.acquire("contended", () => false, () => new Promise(resolve => {
    finish = resolve;
    entered();
  }));
  await inFlight;
  let checks = 0;
  try {
    await assert.rejects(second.acquire("contended", () => false, () => assert.fail("contender dispatched"),
      () => ++checks < 3), { code: "deadline-exceeded" });
    assert.equal((await counter.get()).get("attempts"), 1);
  } finally { finish({ observed: true }); }
  assert.deepEqual(await holder, { observed: true });

  checks = 0;
  await assert.rejects(second.acquire("committed-before-deadline", () => false, () => assert.fail("late dispatch"),
    () => ++checks < 4), { code: "deadline-exceeded" });
  assert.equal((await counter.get()).get("attempts"), 2);
});
