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

function syntheticNativeSource() {
  let phase = "scheduled";
  let clockFloor = Date.now();
  const now = () => Math.max(clockFloor, Date.now());
  const start = now() + 2 * 3_600_000;
  const date = time => new Date(time).toISOString().slice(0, 10);
  const targetDate = date(start);
  const season = new Date(start).getUTCFullYear() - 1;
  const playerId = randomUUID();
  const teamId = randomUUID();
  const awayId = randomUUID();
  const matchId = randomUUID();
  const player = { id: playerId, name: "Synthetic native athlete", team_id: teamId, sport: "basketball", league_name: "NBA" };
  const away = { id: awayId, name: "Synthetic Away", short_name: "SYA" };
  const fixture = (id, when) => ({ id, match_id: id, season, sport: "basketball", league: "NBA",
    season_type: "Regular Season", game_date: date(when), time_precision: "timestamp", kickoff_utc: new Date(when).toISOString(),
    home: { id: teamId }, away, status: "finished" });
  const upcoming = fixture(matchId, start);
  const historical = Array.from({ length: 20 }, (_, i) => fixture(randomUUID(), start - (i + 2) * 86_400_000));
  const stats = i => ({ points: 15 + i % 8, rebounds: 4 + i % 4, assists: 3 + i % 4,
    three_pointers_made: 1 + i % 3, minutes: 25 + i % 7 });
  const counts = new Map();
  const page = (data, limit, offset = 0) => ({ data, pagination: { total: data.length, limit, offset } });
  const transport = createBigBallsTransport({ datasetKind: "synthetic", now: () => now() - 500,
    offlineCredential: "offline-placeholder", offlineFetch(raw) {
      const url = new URL(raw);
      const path = url.pathname;
      counts.set(raw, (counts.get(raw) ?? 0) + 1);
      let value;
      if (path === "/v1/matches" && url.searchParams.has("date")) {
        const status = phase === "conflict" ? "cancelled" : phase;
        const row = { ...upcoming, status, ...(phase === "conflict" ? { away: { id: randomUUID() } } : {}) };
        value = page(url.searchParams.get("date") === targetDate ? [row] : [], 100);
      } else if (path === "/v1/players") {
        value = page(url.searchParams.get("teamId") === teamId ? [player] : [], 50,
          Number(url.searchParams.get("offset")));
      } else if (path.endsWith("/profile")) {
        value = { data: { id: playerId, current_team_id: teamId, sport: "basketball" } };
      } else if (path.endsWith("/gamelog")) {
        value = { data: historical.map((row, i) => {
          const line = stats(i);
          return { date: row.game_date, abbr: away.short_name, opponent: away.name, postseason: false,
            min_played: line.minutes, pts: line.points, reb: line.rebounds, ast: line.assists, fg3m: line.three_pointers_made };
        }) };
      } else if (path === "/v1/matches") {
        value = { ...page(historical, 200), meta: { source_precedence: { key: "canonical_game_id", rule: "synthetic fixture only" } } };
      } else if (path.endsWith("/box")) {
        const id = path.split("/")[4];
        const index = historical.findIndex(row => row.id === id);
        assert.ok(index >= 0 || id === matchId, "unexpected synthetic box identity");
        value = { data: { match_id: id, home: [{ player_id: playerId, team_id: teamId,
          name: player.name, ...stats(Math.max(index, 0)) }], away: [] },
        meta: { box_available: true, players_returned: 1, players_unassigned: 0 } };
      } else assert.fail("Unrecognised synthetic profile");
      return new Response(JSON.stringify(value), { headers: {
        "content-type": "application/json", "bbs-version": "2026-11-09"
      } });
    }
  });
  return { now, start, playerId, matchId, counts, transport, phase(value) {
    phase = value;
    clockFloor = Math.max(clockFloor + 6 * 60_000, start + 3_600_000);
  } };
}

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
            match_id: match, status: "scheduled", kickoff_utc: new Date(time + 3_600_000).toISOString(),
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
