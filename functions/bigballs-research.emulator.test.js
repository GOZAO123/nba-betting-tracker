"use strict";

const assert = require("node:assert/strict");
const { randomUUID, createHash } = require("node:crypto");
const { test, after } = require("node:test");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { FieldValue, getFirestore } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createBigBallsStore } = require("./bigballs-research-store");
const { createBigBallsActions } = require("./bigballs-research");
const { reserveAcquisition } = require("./mock-research-firestore");
const { createBigBallsTransport, requestPath } = require("./bigballs-transport");

assert.match(process.env.FIRESTORE_EMULATOR_HOST || "", /^127\.0\.0\.1:[0-9]+$/);
const projectId = "demo-nba-statistical-research";
const app = initializeApp({ projectId }, "big-balls-test");
const otherApp = initializeApp({ projectId }, "big-balls-test-second");
const db = getFirestore(app);
const otherDb = getFirestore(otherApp);
const serverTimestamp = FieldValue.serverTimestamp;
const native = () => import("./research-models/tools/bigballs-backend-native.mjs");
const counter = day => db.doc("mockResearchPersistence/accounting-bigballs-" + day);
const hash = text => createHash("sha256").update(text).digest("hex");
after(() => Promise.all([deleteApp(app), deleteApp(otherApp)]));

test("retained replay preserves genuine forecast and result bytes and exactly reproduces native evaluation", async () => {
  const { loadRetainedBrunson } = await import("../tests/fixtures/bigballs-retained-replay.mjs");
  const { evaluateNativeForecasts } = await import("../tools/bigballs-native-forecast.mjs");
  const { join } = require("node:path");
  const root = process.env.NBA_TEST_RETAINED_PILOT;
  assert.ok(root, "Pass the private read-only pilot directory to the test process.");
  const fixture = loadRetainedBrunson(root);
  const ownerUid = randomUUID();
  const args = { db, ownerUid, HttpsError, serverTimestamp, mode: "retained-replay" };
  const store = createBigBallsStore(args);
  const actions = createBigBallsActions({ ...args, enabled: () => true, store, loadNative: native, replaySource: () => fixture });
  const request = { auth: { uid: ownerUid, token: { email_verified: true } }, data: {} };
  const disabled = createBigBallsActions({ ...args, enabled: () => false, store });
  await assert.rejects(disabled.analyze(request), { code: "failed-precondition" });
  await assert.rejects(actions.review({ data: {} }), { code: "unauthenticated" });
  await assert.rejects(actions.review({ ...request, auth: { ...request.auth, uid: "other" } }), { code: "permission-denied" });
  await assert.rejects(actions.analyze({ ...request, data: { url: "https://example.test" } }), { code: "invalid-argument" });
  const untestedDay = new Date().toISOString().slice(0, 10);
  const before = (await counter(untestedDay).get()).get("attempts");
  const [a, b] = await Promise.all([actions.analyze(request), actions.analyze(request)]);
  assert.deepEqual(a.forecasts, b.forecasts);
  assert.equal(a.forecasts[0].forecastSha256, fixture.forecast.sha256);
  const second = createBigBallsStore({ ...args, db: otherDb });
  const again = createBigBallsActions({ ...args, enabled: () => true, store: second, loadNative: native, replaySource: () => fixture });
  const reviewed = await actions.review(request);
  assert.equal(reviewed.newlyReconciled, 1);
  assert.deepEqual(reviewed.evaluation, evaluateNativeForecasts([join(root, "forecast")]));
  assert.equal(reviewed.evaluation.scheduleOnlyDescriptive.distinctGames, 1);
  assert.equal(Object.keys(reviewed.evaluation.scheduleOnlyDescriptive.byEvidenceStatus.played.markets).length, 8);
  assert.deepEqual(reviewed.evaluation.groups.independent_pre_tipoff, {});
  assert.deepEqual(reviewed.evaluation.groups.provider_nonstarted_after_preservation, {});
  assert.deepEqual(reviewed.outcomeFingerprints, [fixture.results[0].sha256]);
  assert.equal((await again.review(request)).alreadyReviewed, 1);
  const key = (await native()).keyForForecast(fixture.forecast.value.target);
  assert.equal((await second.get(key)).sha256, fixture.forecast.sha256);
  assert.equal(hash(JSON.stringify((await second.get(key)).value)), fixture.forecast.sha256);
  assert.equal((await counter(untestedDay).get()).get("attempts"), before);
  await assert.rejects(second.create({ ...fixture.forecast.value, datasetKind: "synthetic" }, fixture.seal.value),
    { code: "failed-precondition" });
  const changed = { ...fixture.forecast.value, purpose: "changed" };
  await assert.rejects(second.create(changed, { ...fixture.seal.value, forecastSha256: hash(JSON.stringify(changed)) }),
    { code: "already-exists" });
  const prospective = createBigBallsStore({ ...args, mode: "prospective" });
  assert.equal(await prospective.get(key), null);
  await assert.rejects(prospective.create(fixture.forecast.value, fixture.seal.value), { code: "failed-precondition" });
  const late = structuredClone(fixture.forecast.value);
  late.historicalProvenance.sources[0].retrievedAtUtc = new Date(late.cutoff).toISOString();
  await assert.rejects(second.create(late, fixture.seal.value), { code: "failed-precondition" });

  const base = { forecast: fixture.forecast.value, preservedAt: fixture.seal.value.preservedAt, lifecycle: fixture.lifecycle,
    asOf: Date.now() };
  const m = await native();
  assert.equal(m.deriveNativeOutcome(base).status, "missing_box");
  const body = JSON.parse(Buffer.from(fixture.box.body, "base64"));
  const target = fixture.forecast.value.target;
  const row = body.data[target.side].find(p => p.player_id === target.playerId);
  const withBox = () => {
    const bytes = Buffer.from(JSON.stringify(body));
    return { ...fixture.box, body: bytes.toString("base64"), meta: { ...fixture.box.meta, sha256: hash(bytes) } };
  };
  row.did_not_play = true;
  assert.equal(m.deriveNativeOutcome({ ...base, box: withBox() }).status, "participation_conflict");
  row.minutes = row.seconds_played = row.points = row.rebounds = row.assists = row.three_pointers_made = 0;
  assert.equal(m.deriveNativeOutcome({ ...base, box: withBox() }).status, "explicit_dnp");
});

test("genuine cache pages charge once, ambiguous attempts remain held, and 899/900/901 roll over", async () => {
  let time = Date.parse("2030-01-19T23:59:54Z");
  const now = () => time;
  const ownerUid = randomUUID();
  const args = { db, ownerUid, HttpsError, serverTimestamp, now, mode: "prospective" };
  const one = createBigBallsStore(args);
  const two = createBigBallsStore({ ...args, db: otherDb });
  await counter("2030-01-19").set({ kind: "bigballs", day: "2030-01-19", attempts: 898 });
  const page = { type: "roster", teamId: randomUUID(), offset: 0 };
  let calls = 0;
  const mock = createBigBallsTransport({ now, offlineCredential: "offline-placeholder", offlineFetch() {
    calls++;
    return new Response(JSON.stringify({ data: [] }), { headers: {
      "content-type": "application/json", "bbs-version": "2026-11-09"
    } });
  } });
  const pair = await Promise.all([one.acquire(page, 60_000, mock), two.acquire(page, 60_000, mock)]);
  assert.deepEqual(pair[0], pair[1]);
  assert.equal(calls, 1);
  assert.equal((await counter("2030-01-19").get()).get("attempts"), 899);
  const next = { ...page, offset: 50 };
  await assert.rejects(one.acquire(next, 60_000, () => { calls++; throw new Error("offline failure"); }), /offline failure/);
  await assert.rejects(two.acquire(next, 60_000, mock), { code: "failed-precondition" });
  assert.equal((await counter("2030-01-19").get()).get("attempts"), 900);
  await assert.rejects(two.acquire({ ...page, offset: 100 }, 60_000, mock), { code: "resource-exhausted" });
  assert.equal(calls, 2);
  time += 6_000;
  await assert.rejects(two.acquire(next, 60_000, mock), { code: "failed-precondition" });
  await two.acquire({ ...page, offset: 100 }, 60_000, mock);
  assert.equal((await counter("2030-01-20").get()).get("attempts"), 1);
  assert.equal(calls, 3);
});

test("shared rate reservations admit the 85th in 65 seconds and deny the next", async () => {
  const now = Date.parse("2030-01-21T00:01:00Z");
  const rate = db.doc("mockResearchPersistence/bigballs-dispatch-rate");
  await rate.set({ reservations: Array(84).fill(now - 1_000) });
  const reserve = client => client.runTransaction(transaction => reserveAcquisition({
    db: client, transaction, kind: "bigballs", time: now, serverTimestamp, rateControlled: true
  }));
  assert.deepEqual((await Promise.all([reserve(db), reserve(otherDb)])).sort(), [false, true]);
  const later = now + 65_000;
  assert.equal(await db.runTransaction(transaction =>
    reserveAcquisition({ db, transaction, kind: "bigballs", time: later, serverTimestamp, rateControlled: true })), true);
});

test("bounded discovery visits multiple fixtures and players and abstains without admitted native history", async () => {
  const time = Date.parse("2030-01-21T18:00:00Z");
  const uid = randomUUID();
  const teams = Array.from({ length: 4 }, () => randomUUID());
  const players = Array.from({ length: 4 }, () => randomUUID());
  const games = Array.from({ length: 2 }, (_, index) => {
    const matchId = randomUUID();
    return { id: matchId, match_id: matchId, status: "scheduled", season: 2029,
      kickoff_utc: new Date(time + 3_600_000 * (index + 1)).toISOString(), game_date: "2030-01-21",
      home: { id: teams[index * 2] }, away: { id: teams[index * 2 + 1] } };
  });
  const tested = new Set();
  const fixtures = new Set();
  const staged = await native();
  // This is a shape-only service double. It cannot reach the network or
  // preserve a fabricated provider forecast.
  const shapeDouble = {
    readProviderEvidence: input => input,
    finishNativeForecast: () => assert.fail("Incomplete history reached the native model")
  };
  const actions = createBigBallsActions({ mode: "prospective", ownerUid: uid, HttpsError, enabled: () => true,
    now: () => time, transport: () => assert.fail("Discovery was unexpectedly dispatched"), loadNative: () => ({ ...staged, ...shapeDouble }),
    store: {
      claimDiscovery: () => ({ token: "shape", cursor: null }),
      releaseDiscovery: () => {},
      get(key) { fixtures.add(key.split(":")[0]); return null; },
      create() { assert.fail("Shape-only evidence was preserved"); },
      acquire(profile) {
        assert.match(requestPath(profile), /^\/v1\//);
        let data;
        if (profile.type === "fixtures") data = profile.date === "2030-01-21" ? games : [];
        if (profile.type === "roster") data = [{ team_id: profile.teamId, id: players[teams.indexOf(profile.teamId)],
          name: "Synthetic fixture athlete", sport: "basketball", league_name: "NBA" }];
        if (profile.type === "profile") tested.add(profile.playerId);
        if (profile.type === "history") data = [];
        return { payload: { data, pagination: data && { total: data.length, offset: 0,
          limit: profile.type === "fixtures" ? 100 : 50 } } };
      }
    } });
  const result = await actions.analyze({ auth: { uid, token: { email_verified: true } }, data: {} });
  assert.equal(result.status, "empty");
  assert.equal(fixtures.size, 2);
  assert.equal(tested.size, 4);
  assert.deepEqual(result.forecasts, []);
});

const syntheticScope = ownerUid => db.doc("bigBallsResearchPersistence/" + hash("prospective-test:" + ownerUid));

const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");

async function syntheticProspective(source) {
  // Reset only the synthetic emulator rate pocket after another fixture advances its clock.
  await db.doc("mockResearchPersistence/bigballs-test-dispatch-rate").delete();
  const ownerUid = randomUUID();
  const args = { db, ownerUid, HttpsError, serverTimestamp, now: source.now, mode: "prospective-test" };
  const make = client => {
    const store = createBigBallsStore({ ...args, db: client });
    return { store, actions: createBigBallsActions({ ...args, enabled: () => true, store, loadNative: native,
      transport: source.transport }) };
  };
  const request = { auth: { uid: ownerUid, token: { email_verified: true } }, data: {} };
  const { store, actions } = make(db);
  let result;
  for (let i = 0; i < 6; i++) {
    const before = [...source.counts.values()].reduce((a, b) => a + b, 0);
    result = await (i % 2 ? make(otherDb).actions : actions).analyze(request);
    assert.ok([...source.counts.values()].reduce((a, b) => a + b, 0) - before <= 8);
    if (result.forecasts.length) break;
  }
  assert.equal(result.datasetKind, "synthetic");
  assert.equal(result.forecasts.length, 1, JSON.stringify({ status: result.status, more: result.more, calls: source.counts.size }));
  const key = source.matchId + ":" + source.playerId;
  return { ...args, store, actions, request, key, result, make, scope: syntheticScope(ownerUid) };
}

test("synthetic prospective evidence passes native validators, freezes all eight markets, and reconciles once", async () => {
  const source = syntheticNativeSource();
  const h = await syntheticProspective(source);
  const [forecast] = h.result.forecasts;
  assert.equal(forecast.markets.length, 8);
  assert.ok(forecast.markets.every(row => Number.isFinite(row.projection) &&
    ["P0", "P1", "P2"].every(id => Number.isFinite(row.probabilities[id]?.probabilities?.over))));
  const record = await h.make(otherDb).store.get(h.key);
  assert.equal(record.value.historicalProvenance.appearances.length, 20);
  assert.equal(record.value.datasetKind, "synthetic");
  assert.equal(record.sha256, forecast.forecastSha256);
  const frozen = await h.scope.collection("forecasts").doc(hash(h.key)).get();
  const timestamp = frozen.get("createdAt").toMillis();
  assert.ok(timestamp >= record.value.generatedAt && timestamp < record.value.deadline);
  assert.equal(timestamp, record.preservedAt);
  assert.equal((await h.store.create(record.value)).inserted, false);
  const scope = "stale-owner-rehearsal";
  const old = await h.store.claimDiscovery(scope);
  const future = createBigBallsStore({ ...h, now: () => old.until + 1 });
  const newLease = await future.claimDiscovery(scope);
  assert.notEqual(newLease.token, old.token);
  await assert.rejects(h.store.create(record.value, undefined, old.token), { code: "aborted" });
  await assert.rejects(h.store.checkpoint(old.token, h.key, { state: "completed", deadline: record.value.deadline }),
    { code: "aborted" });
  await future.releaseDiscovery(newLease.token, null);
  source.phase("finished");
  const reviewed = await h.actions.review(h.request);
  assert.equal(reviewed.newlyReconciled, 1);
  assert.equal(reviewed.evaluation.datasetKind, "synthetic");
  assert.equal(Object.keys(reviewed.evaluation.scheduleOnlyDescriptive.byEvidenceStatus.played.markets).length, 8);
  const outcomes = await h.scope.collection("outcomes").get();
  assert.equal(outcomes.size, 1);
  assert.equal(outcomes.docs[0].get("forecastSha256"), record.sha256);
  const count = [...source.counts.values()].reduce((a, b) => a + b, 0);
  assert.equal((await h.make(otherDb).actions.review(h.request)).alreadyReviewed, 1);
  assert.equal([...source.counts.values()].reduce((a, b) => a + b, 0), count);
  assert.equal((await h.store.get(h.key)).sha256, record.sha256);
  assert.equal(await createBigBallsStore({ ...h, mode: "prospective" }).get(h.key), null);
});

test("late commit preserves immutable bytes, isolates the pending row, and leaves the valid forecast reviewable", async () => {
  const source = syntheticNativeSource();
  const h = await syntheticProspective(source);
  const good = await h.store.get(h.key);
  const bad = structuredClone(good.value);
  bad.target.playerId = randomUUID();
  bad.deadline = Date.now() - 100;
  bad.cutoff = bad.generatedAt = bad.deadline - 1;
  for (const receipt of [...bad.receipts, ...bad.historicalProvenance.sources]) {
    receipt.retrievedAtUtc = new Date(bad.cutoff - 1).toISOString();
  }
  const badKey = bad.target.matchId + ":" + bad.target.playerId;
  const controlled = createBigBallsStore({ ...h, now: () => bad.deadline - 1 });
  const result = await controlled.create(bad);
  assert.equal(result.record.exclusion, "late_preservation");
  assert.equal(result.inserted, false);
  const saved = await h.scope.collection("forecasts").doc(hash(badKey)).get();
  assert.ok(saved.get("createdAt").toMillis() >= bad.deadline);
  assert.equal(saved.get("nativePayload"), JSON.stringify(bad));
  assert.equal((await h.scope.collection("pending").doc(hash(badKey)).get()).exists, false);
  assert.equal((await h.scope.collection("exclusions").doc(hash(badKey)).get()).get("reason"), "late_preservation");
  // Exercise an invalid record left pending by an interrupted writer.
  await h.scope.collection("pending").doc(hash(badKey)).set({ key: badKey, checkAfter: 0 });
  source.phase("finished");
  const reviewed = await h.actions.review(h.request);
  assert.deepEqual(reviewed.exclusions, [{ key: badKey, reason: "late_preservation" }]);
  assert.equal(reviewed.newlyReconciled, 1);
  assert.equal((await h.store.get(h.key)).sha256, good.sha256);
  assert.equal((await h.store.get(badKey)).exclusion, "late_preservation");
});

test("verified cancellation freezes an unscored outcome while postponed and mismatched evidence remain open", async () => {
  const source = syntheticNativeSource();
  const h = await syntheticProspective(source);
  source.phase("postponed");
  assert.equal((await h.actions.review(h.request)).unresolved[0].status, "schedule_conflict");
  source.phase("conflict");
  assert.equal((await h.actions.review(h.request)).unresolved[0].status, "schedule_conflict");
  source.phase("cancelled");
  const review = await h.actions.review(h.request);
  assert.equal(review.newlyReconciled, 1);
  const bucket = review.evaluation.groups.schedule_only.cancelled;
  assert.equal(bucket.scored, false);
  assert.equal(bucket.markets.PTS.point.models.M3.eligibleOutcomeCount, 0);
  const [saved] = await h.store.recent();
  assert.equal(saved.result.status, "cancelled");
  assert.equal(saved.result.boxReceipt, null);
  const count = [...source.counts.values()].reduce((a, b) => a + b, 0);
  assert.equal((await h.actions.review(h.request)).alreadyReviewed, 1);
  assert.equal([...source.counts.values()].reduce((a, b) => a + b, 0), count);
  assert.equal(await h.store.observeTerminal(source.matchId, { status: "missing_box", lifecycleStatus: "finished",
    lifecycleReceipt: { datasetKind: "synthetic", rawSha256: hash("contradictory fixture"), observedAt: source.now() } }), false);
});

test("fenced discovery resumes in a fresh process and rotates past unavailable players to later fixtures", async () => {
  const { promisify } = require("node:util");
  const { execFile } = require("node:child_process");
  const time = Date.parse("2030-01-21T18:00:00Z");
  const ownerUid = randomUUID();
  const args = { db, ownerUid, HttpsError, serverTimestamp, now: () => time, mode: "prospective" };
  const make = client => createBigBallsStore({ ...args, db: client });
  const fixtures = Array.from({ length: 2 }, () => randomUUID()).sort();
  const teams = Array.from({ length: 4 }, () => randomUUID()).sort();
  const players = Array.from({ length: 17 }, () => randomUUID()).sort();
  const stored = new Set(players.slice(0, 3));
  const historyCalls = [];
  let unavailable = true;
  const actions = client => {
    const store = make(client);
    return createBigBallsActions({ ...args, enabled: () => true, loadNative: () => ({ readProviderEvidence: value => value }),
      transport: () => assert.fail("Shape-only test must not dispatch"),
      store: { ...store, get: key => stored.has(key.split(":")[1]) ? { value: "stubbed-existing" } : null,
        acquire(profile) {
          let data = [];
          if (profile.type === "fixtures" && profile.date === "2030-01-21") data = fixtures.map((match, index) => ({
            match_id: match, season: 2029, status: "scheduled", kickoff_utc: new Date(time + 3_600_000).toISOString(),
            home: { id: teams[index * 2] }, away: { id: teams[index * 2 + 1] } }));
          if (profile.type === "roster") data = (profile.teamId === teams[0] ? players.slice(0, 16) :
            profile.teamId === teams[2] ? players.slice(16) : []).map(id => ({
            team_id: profile.teamId, id, name: "Synthetic discovery row", sport: "basketball", league_name: "NBA"
          }));
          if (profile.type === "history") {
            historyCalls.push(profile.playerId);
            if (unavailable) {
              unavailable = false;
              throw new HttpsError("unavailable", "Synthetic history failure");
            }
          }
          return { payload: { data, pagination: { total: data.length, offset: 0,
            limit: profile.type === "fixtures" ? 100 : 50 } } };
        }
      } });
  };
  const req = { auth: { uid: ownerUid, token: { email_verified: true } }, data: {} };
  const first = await actions(db).analyze(req);
  assert.equal(first.status, "partial");
  assert.deepEqual(historyCalls, [players[3]]);
  const control = await promisify(execFile)(process.execPath, ["-e", `
    const { initializeApp, deleteApp } = require("firebase-admin/app");
    const { getFirestore } = require("firebase-admin/firestore");
    const { createHash } = require("node:crypto");
    const app = initializeApp({ projectId: process.argv[1] });
    const key = createHash("sha256").update("prospective:" + process.argv[2]).digest("hex");
    getFirestore(app).doc("bigBallsResearchPersistence/" + key + "/control/discovery").get()
      .then(async state => { console.log(JSON.stringify(state.get("cursor"))); await deleteApp(app); })
      .catch(() => { process.exitCode = 1; });
  `, projectId, ownerUid], { cwd: __dirname, timeout: 10_000 });
  assert.ok(JSON.parse(control.stdout).position.endsWith(players[3]));
  const second = await actions(otherDb).analyze(req);
  assert.equal(second.status, "partial");
  assert.deepEqual(historyCalls, players.slice(3, 16));
  const third = await actions(db).analyze(req);
  assert.equal(third.status, "empty");
  assert.deepEqual(historyCalls, players.slice(3));
  const scope = "2030-01-21:2030-01-22";
  const claims = await Promise.all([make(db).claimDiscovery(scope), make(otherDb).claimDiscovery(scope)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const winner = claims.find(Boolean);
  await make(otherDb).releaseDiscovery("non-owner-token", { position: "invalid" });
  assert.equal(await make(db).claimDiscovery(scope), null);
  await make(db).releaseDiscovery(winner.token, { position: "old-slate", retry: 1 });
  assert.equal((await make(db).claimDiscovery("2030-01-22")).cursor, null);
});

test("offline worker resumes across clients and preserves eight synthetic forecasts across independent teams and UTC slates", async () => {
  const base = Date.parse("2042-01-21T20:00:00Z");
  let stopped = false;
  let stopTriggered = false;
  const source = syntheticNativeSource({ multi: true, now: () => base, beforeResponse() {
    if (source.counts.size === 3 && !stopTriggered) {
      stopTriggered = true;
      stopped = true;
    }
  } });
  const timestamp = () => require("firebase-admin/firestore").Timestamp.fromMillis(source.now());
  await db.doc("mockResearchPersistence/bigballs-test-dispatch-rate").delete();
  const ownerUid = randomUUID();
  const args = { ownerUid, HttpsError, serverTimestamp: timestamp, now: source.now, mode: "prospective-test" };
  const gates = { enabled: () => true, emergencyStop: () => stopped };
  const make = client => createBigBallsActions({ ...args, enabled: () => true,
    store: createBigBallsStore({ ...args, db: client }), loadNative: native,
    transport: source.transport
  });
  const cold = await make(db).planOffline();
  assert.equal(cold.knownNewReservations, 2);
  assert.equal(cold.validCacheHits, 0);
  assert.ok(cold.upperEstimate > cold.knownNewReservations);
  assert.equal((await make(db).runOfflineBatch()).status, "disabled");
  assert.equal(source.counts.size, 0);
  await make(db).runOfflineWorker(gates);
  assert.equal(stopped, true);
  assert.equal(source.counts.size, 3);
  assert.equal((await make(otherDb).runOfflineBatch(gates)).status, "disabled");
  const mixed = await make(db).planOffline();
  assert.ok(mixed.validCacheHits > 0 && mixed.knownNewReservations > 0);
  const resolutions = source.counts.size;
  assert.equal(resolutions, 3);
  stopped = false;
  const batches = await make(otherDb).runOfflineWorker(gates, 16);
  const forecasts = batches.flatMap(batch => batch.forecasts);
  assert.equal(forecasts.length, 8, JSON.stringify(batches.map(batch => ({ deferred: batch.deferred, unresolved: batch.unresolved }))));
  assert.equal(new Set(forecasts.map(row => row.fixtureId)).size, 2);
  assert.equal(new Set(forecasts.map(row => row.playerId)).size, 8);
  assert.ok(forecasts.every(row => row.markets.length === 8));
  const boxCounts = [...source.counts].filter(([url]) => url.endsWith("/box"));
  assert.equal(boxCounts.length, 40);
  assert.ok([...source.counts.values()].every(count => count === 1));
  const stored = syntheticScope(ownerUid).collection("forecasts");
  const frozen = snapshot => snapshot.docs.map(doc => [doc.id, doc.get("nativePayload"), doc.get("sha256")]);
  const before = frozen(await stored.get());
  const warm = await make(db).planOffline();
  assert.equal(warm.knownNewReservations, 0);
  assert.equal(warm.unresolved.length, 0);
  const rerun = await make(db).runOfflineWorker(gates);
  assert.equal(rerun.flatMap(batch => batch.forecasts).length, 0);
  assert.deepEqual(frozen(await stored.get()), before);
  assert.ok([...source.counts.values()].every(count => count === 1));
  console.log("Synthetic offline worker metrics", JSON.stringify({ fixtures: 2, playerFixturePairs: 8,
    distinctPlayers: new Set(forecasts.map(row => row.playerId)).size, forecasts: 8,
    uniqueAttempts: source.counts.size, sharedBoxes: boxCounts.length, stoppedAtAttempts: 3,
    resumeCacheHits: batches.reduce((sum, batch) => sum + batch.acquisition.cacheHits, 0),
    rerunCacheHits: rerun.reduce((sum, batch) => sum + batch.acquisition.cacheHits, 0) }));
});

test("offline acquisition holds uncertain dispatch across UTC rollover and respects a confirmed cooldown", async () => {
  let time = Date.parse("2041-01-21T23:59:50Z");
  const args = { db, ownerUid: randomUUID(), HttpsError, serverTimestamp, now: () => time, mode: "prospective-test" };
  const make = client => createBigBallsStore({ ...args, db: client });
  const first = make(db);
  const resumed = make(otherDb);
  const rate = db.doc("mockResearchPersistence/bigballs-test-dispatch-rate");
  await rate.delete();
  const uncertain = { type: "box", matchId: randomUUID() };
  const limited = { type: "box", matchId: randomUUID() };
  const canStart = () => true;
  await assert.rejects(first.acquire(uncertain, 0, () => {
    throw Object.assign(new HttpsError("unavailable", "Synthetic ambiguous result"), { holdMs: 60_000 });
  }, canStart), { code: "unavailable" });
  const confirmed = createBigBallsTransport({ datasetKind: "synthetic", now: args.now,
    offlineCredential: "offline-placeholder", offlineFetch: () => new Response(null, { status: 429 }) });
  await assert.rejects(first.acquire(limited, 0, confirmed, canStart), { code: "resource-exhausted" });
  const accounting = date => db.doc("mockResearchPersistence/accounting-bigballs-test-" + date);
  assert.equal((await accounting("2041-01-21").get()).get("attempts"), 2);
  time += 20_000;
  const unexpected = () => assert.fail("Uncertain or cooled-down acquisition was dispatched");
  await assert.rejects(resumed.acquire(uncertain, 0, unexpected, canStart), { code: "failed-precondition" });
  await assert.rejects(resumed.acquire(limited, 0, unexpected, canStart), { code: "resource-exhausted" });
  assert.equal((await accounting("2041-01-22").get()).exists, false);
  time += 60_000;
  await assert.rejects(resumed.acquire(limited, 0, () => {
    throw new HttpsError("unavailable", "Synthetic dispatch after cooldown");
  }, canStart), { code: "unavailable" });
  assert.equal((await accounting("2041-01-22").get()).get("attempts"), 1);
  assert.equal((await accounting("2041-01-21").get()).get("attempts"), 2);
});

test("a killed worker recovers in a new process at each durable acquisition boundary", async t => {
  const { fork } = require("node:child_process");
  const { once } = require("node:events");
  const { join } = require("node:path");
  const script = join(__dirname, "synthetic-bigballs-worker-child.cjs");
  const states = ["before_reservation", "after_reservation", "during_dispatch", "after_evidence", "after_forecast"];
  let offset = 0;
  for (const stage of states) await t.test(stage, { timeout: 55_000 }, async () => {
    const owner = randomUUID();
    const base = Date.parse("2043-02-01T23:59:30Z") + offset++ * 86_400_000;
    const day = new Date(base).toISOString().slice(0, 10);
    const daily = db.doc("mockResearchPersistence/accounting-bigballs-test-" + day);
    const scope = syntheticScope(owner);
    const start = (time, boundary) => fork(script, [owner, String(base), String(time), boundary],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    const awaitMessage = child => new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error("Worker barrier timed out"));
      }, 42_000);
      child.once("message", value => { clearTimeout(timer); resolve(value); });
      child.once("error", error => { clearTimeout(timer); reject(error); });
      child.once("exit", (code, signal) => { clearTimeout(timer); reject(new Error("Worker exited before barrier: " + code + "/" + signal)); });
    });
    let child = start(base, stage);
    try {
      const reached = await awaitMessage(child);
      assert.equal(reached.stage, stage);
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      const evidence = scope.collection("testEvidence").doc(hash(reached.identity));
      const forecast = scope.collection("forecasts").doc(hash(reached.key));
      const before = await Promise.all([daily.get(), evidence.get(), forecast.get()]);
      const attempt = await daily.collection("attempts").where("requestKey", "==", hash(reached.identity)).get();
      const expectedState = { after_reservation: "reserved", during_dispatch: "dispatch_intent",
        after_evidence: "succeeded", after_forecast: "succeeded" }[stage];
      assert.deepEqual(attempt.docs.map(doc => doc.get("state")), expectedState ? [expectedState] : []);
      child = start(base + 45_000, "none");
      const resumedExit = once(child, "exit");
      const resumed = await awaitMessage(child);
      assert.deepEqual(await resumedExit, [0, null]);
      assert.equal(resumed.stage, "done");
      const held = ["after_reservation", "during_dispatch"].includes(stage);
      assert.equal(resumed.sentTarget, Number(stage === "before_reservation"));
      assert.equal(resumed.disposition, held ? "held_uncertain" : "completed");
      assert.equal(resumed.forecasts, held || stage === "after_forecast" ? 1 : 2);
      const after = await Promise.all([daily.get(), evidence.get(), forecast.get()]);
      assert.deepEqual(after[0].data(), before[0].data());
      if (before[1].exists) assert.deepEqual(after[1].data(), before[1].data());
      if (before[2].exists) assert.deepEqual(after[2].data(), before[2].data());
      assert.equal((await scope.collection("forecasts").get()).size, held ? 1 : 2);
      console.log("Worker restart boundary", stage, JSON.stringify({ priorReservations: before[0].get("attempts"),
        attemptState: expectedState ?? "absent", forecastsAdded: resumed.forecasts, targetDispatchedOnRestart: resumed.sentTarget }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  });
});

test("worker respects an exhausted UTC budget, continues beyond an unavailable early player and expires missed work", async () => {
  const { Timestamp } = require("firebase-admin/firestore");
  const base = Date.parse("2045-01-21T23:59:30Z");
  let time = base;
  let early;
  const source = syntheticNativeSource({ now: () => time, anchor: base, playerCount: 3, beforeResponse(url) {
    if (url.pathname.endsWith("/" + early.id + "/profile")) throw new Error("Injected ambiguous offline failure");
  } });
  early = [...source.groups[0].players].sort((a, b) => a.id.localeCompare(b.id))[0];
  const ownerUid = randomUUID();
  const args = { db, ownerUid, HttpsError, mode: "prospective-test", now: source.now,
    serverTimestamp: () => Timestamp.fromMillis(time) };
  const make = client => {
    const store = createBigBallsStore({ ...args, db: client });
    return { store, actions: createBigBallsActions({ ...args, store, loadNative: native,
      transport: source.transport, enabled: () => true }) };
  };
  const { store, actions } = make(db);
  for (const date of ["2045-01-21", "2045-01-22"]) {
    await store.acquire({ type: "fixtures", date }, 300_000, source.transport);
  }
  for (const teamId of [source.groups[0].teamId, source.groups[0].away.id]) {
    await store.acquire({ type: "roster", teamId, offset: 0 }, 3_600_000, source.transport);
  }
  const old = db.doc("mockResearchPersistence/accounting-bigballs-test-2045-01-21");
  await old.update({ attempts: 899 });
  const gates = { enabled: () => true, emergencyStop: () => false };
  const earlyKey = source.matchId + ":" + early.id;
  const [first, overlap] = await Promise.all([actions.runOfflineBatch(gates), make(otherDb).actions.runOfflineBatch(gates)]);
  const initial = [first, overlap].filter(batch => batch.acquisition);
  assert.equal(initial.reduce((sum, batch) => sum + batch.acquisition.committedReservations, 0), 1);
  assert.equal(initial.reduce((sum, batch) => sum + batch.acquisition.failedOrUncertain, 0), 1);
  assert.equal((await old.get()).get("attempts"), 900);
  const oldFrozen = (await old.get()).data();
  assert.equal((await store.getDisposition(earlyKey)).state, "deferred");
  const plan = await make(otherDb).actions.planOffline();
  assert.equal(plan.quota.dailyRemaining, 0);
  assert.equal(plan.immediatelyAvailable, 0);
  assert.ok(plan.validCacheHits >= 4);
  assert.ok(plan.dependencies.some(row => row.state === "held_uncertain"));
  const count = source.counts.size;
  time += 70_000;
  const later = await make(otherDb).actions.runOfflineWorker(gates, 12);
  assert.equal(later.flatMap(batch => batch.forecasts).length, 2);
  assert.equal((await store.getDisposition(earlyKey)).state, "held_uncertain");
  assert.deepEqual((await old.get()).data(), oldFrozen);
  const current = await db.doc("mockResearchPersistence/accounting-bigballs-test-2045-01-22").get();
  assert.equal(current.get("attempts"), source.counts.size - count);
  const accounting = await actions.offlineAccounting("2045-01-22");
  assert.equal(accounting.committedReservations, current.get("attempts"));
  assert.equal(accounting.succeeded, accounting.committedReservations);
  assert.equal(accounting.unattributedReservations, 0);
  assert.equal(later.reduce((sum, batch) => sum + batch.acquisition.committedReservations, 0), current.get("attempts"));
  assert.equal([...source.counts].find(([url]) => url.endsWith("/" + early.id + "/profile"))[1], 1);
  time = source.start + 1_000;
  const final = await actions.runOfflineWorker(gates);
  assert.equal(final.flatMap(batch => batch.forecasts).length, 0);
  assert.equal((await store.getDisposition(earlyKey)).state, "expired");
  console.log("Integrated budget recovery", JSON.stringify({ priorDay: 900, nextDay: current.get("attempts"),
    rolloverForecasts: 2, priorUncertainDispatches: 1, expiredWork: 1 }));
});

test("emergency stop keeps charged reservations and persisted evidence while blocking new writes", async () => {
  const { Timestamp } = require("firebase-admin/firestore");
  const base = Date.parse("2046-01-21T08:00:00Z");
  for (const stopAt of ["after_reservation", "before_forecast"]) {
    const now = () => base + (stopAt === "before_forecast" ? 86_400_000 : 0);
    const source = syntheticNativeSource({ now });
    let stopped = false;
    const ownerUid = randomUUID();
    const args = { db, HttpsError, ownerUid, now, mode: "prospective-test",
      serverTimestamp: () => Timestamp.fromMillis(now()),
      observe(stage, request) {
        if (stopAt === "after_reservation" && stage === "after_reservation") stopped = true;
        if (stopAt === "before_forecast" && stage === "after_evidence" &&
            request === requestPath({ type: "box", matchId: source.groups[0].historical.at(-1).id })) stopped = true;
      } };
    const store = createBigBallsStore(args);
    const actions = createBigBallsActions({ ...args, store, loadNative: native,
      transport: source.transport, enabled: () => true });
    const gates = { enabled: () => true, emergencyStop: () => stopped };
    const batches = await actions.runOfflineWorker(gates, 12);
    assert.equal(stopped, true);
    assert.equal(batches.flatMap(batch => batch.forecasts).length, 0);
    const reserved = batches.reduce((sum, batch) => sum + batch.acquisition.committedReservations, 0);
    const succeeded = batches.reduce((sum, batch) => sum + batch.acquisition.successful, 0);
    const scope = syntheticScope(ownerUid);
    assert.equal((await scope.collection("forecasts").get()).size, 0);
    if (stopAt === "after_reservation") {
      assert.equal(source.counts.size, 0);
      assert.equal(reserved, 1);
      assert.equal(batches[0].acquisition.withoutDispatchIntent, 1);
    } else {
      assert.equal(reserved, source.counts.size);
      assert.equal(succeeded, reserved);
      assert.equal((await scope.collection("testEvidence").where("state", "==", "ready").get()).size, succeeded);
    }
  }
});

test("read-only cache inspection distinguishes stale, corrupt, reserved, unavailable and uncertain evidence", async () => {
  const base = Date.parse("2047-01-21T08:00:00Z");
  let time = base;
  let entered;
  let release;
  let pause = false;
  const barrier = new Promise(resolve => { entered = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  const source = syntheticNativeSource({ now: () => time, anchor: base });
  const ownerUid = randomUUID();
  const args = { db, HttpsError, ownerUid, now: source.now, mode: "prospective-test", serverTimestamp,
    async observe(stage) {
      if (pause && stage === "after_reservation") { entered(); await held; }
    } };
  const store = createBigBallsStore(args);
  const from = syntheticScope(ownerUid);
  const fixture = { type: "fixtures", date: "2047-01-21" };
  const membership = { type: "profile", playerId: source.playerId };
  const { readProviderEvidence } = await native();
  const inspect = profile => store.inspect(profile, 300_000,
    (value, path, asOf) => readProviderEvidence(value, path, asOf, "synthetic").payload);
  assert.equal((await inspect(fixture)).state, "missing");
  await store.acquire(fixture, 300_000, source.transport);
  assert.equal((await inspect(fixture)).state, "fresh");
  time += 301_000;
  assert.equal((await inspect(fixture)).state, "stale");
  const cached = from.collection("testEvidence").doc(hash(requestPath(fixture)));
  const tampered = JSON.parse((await cached.get()).get("payload"));
  tampered.body = Buffer.from('{"data":[]}').toString("base64");
  await cached.update({ payload: JSON.stringify(tampered) });
  assert.equal((await inspect(fixture)).state, "invalid");
  const calls = source.counts.size;
  await assert.rejects(store.acquire(fixture, 300_000, () => assert.fail("Invalid cache dispatched")),
    { code: "data-loss" });
  assert.equal(source.counts.size, calls);
  pause = true;
  const acquisition = store.acquire(membership, 300_000, () => assert.fail("stopped dispatch"), () => pause);
  try {
    await barrier;
    assert.equal((await inspect(membership)).state, "reserved");
    time += 6_000;
    assert.equal((await inspect(membership)).state, "held_uncertain");
  } finally {
    pause = false;
    release();
    await assert.rejects(acquisition, { code: "deadline-exceeded" });
  }
  const rateLimited = { type: "box", matchId: randomUUID() };
  const reject = createBigBallsTransport({ now: args.now, datasetKind: "synthetic",
    offlineCredential: "offline-placeholder", offlineFetch: () => new Response(null, { status: 429 }) });
  await assert.rejects(store.acquire(rateLimited, 0, reject), { code: "resource-exhausted" });
  assert.equal((await inspect(rateLimited)).state, "temporarily_unavailable");
  const snapshots = await from.collection("testEvidence").get();
  const quota = await store.quota();
  await Promise.all([inspect(fixture), inspect(membership), inspect(rateLimited)]);
  assert.deepEqual((await from.collection("testEvidence").get()).docs.map(doc => doc.data()),
    snapshots.docs.map(doc => doc.data()));
  assert.deepEqual(await store.quota(), quota);
});

test("a fully warm eligible forecast can be preserved with no remaining daily reservations", async () => {
  const { Timestamp } = require("firebase-admin/firestore");
  const base = Date.parse("2048-01-21T08:00:00Z");
  const source = syntheticNativeSource({ now: () => base });
  const ownerUid = randomUUID();
  const args = { db, HttpsError, ownerUid, now: source.now, mode: "prospective-test",
    serverTimestamp: () => Timestamp.fromMillis(base) };
  const store = createBigBallsStore(args);
  const group = source.groups[0];
  const profiles = [{ type: "fixtures", date: "2048-01-21" },
    { type: "roster", teamId: group.teamId, offset: 0 }, { type: "roster", teamId: group.away.id, offset: 0 },
    { type: "profile", playerId: source.playerId }, { type: "history", playerId: source.playerId, season: group.upcoming.season },
    { type: "teamHistory", teamId: group.teamId, season: group.upcoming.season },
    ...group.historical.map(row => ({ type: "box", matchId: row.id }))];
  for (const profile of profiles) await store.acquire(profile, 300_000, source.transport);
  const daily = db.doc("mockResearchPersistence/accounting-bigballs-test-2048-01-21");
  await daily.update({ attempts: 900 });
  const before = (await daily.get()).data();
  const calls = source.counts.size;
  const actions = createBigBallsActions({ ...args, store, loadNative: native, enabled: () => true,
    transport: () => assert.fail("Fully warm worker dispatched with an exhausted budget") });
  const plan = await actions.planOffline();
  assert.equal(plan.validCacheHits, 26);
  assert.equal(plan.knownNewReservations, 0);
  assert.equal(plan.immediatelyAvailable, 0);
  const run = await actions.runOfflineWorker({ enabled: () => true, emergencyStop: () => false });
  assert.equal(run.flatMap(batch => batch.forecasts).length, 1);
  assert.equal(run[0].acquisition.committedReservations, 0);
  assert.equal(run[0].acquisition.cacheHits, 26);
  assert.equal(source.counts.size, calls);
  assert.deepEqual((await daily.get()).data(), before);
  console.log("Warm exhausted worker", JSON.stringify({ dailyReservations: 900, cacheHits: 26, newReservations: 0, forecasts: 1 }));
});
