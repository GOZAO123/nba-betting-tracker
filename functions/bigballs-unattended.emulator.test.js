"use strict";

const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { createHash, randomUUID } = require("node:crypto");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createUnattendedResearch } = require("./bigballs-unattended");
const { createBigBallsStore } = require("./bigballs-research-store");
const { requestPath } = require("./bigballs-transport");
const { measureFirestore } = require("./synthetic-bigballs-meter.cjs");
const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");

assert.match(process.env.FIRESTORE_EMULATOR_HOST || "", /^127\.0\.0\.1:[0-9]+$/);
const app = initializeApp({ projectId: "demo-nba-statistical-research" }, "unattended-rehearsal");
const db = getFirestore(app);
after(() => deleteApp(app));
const hash = text => createHash("sha256").update(text).digest("hex");
const native = () => import("./research-models/tools/bigballs-backend-native.mjs");
const scope = owner => db.collection("bigBallsResearchPersistence").doc(hash("prospective-test:" + owner));
const countAttempts = date => db.doc("mockResearchPersistence/accounting-bigballs-test-" + date);
const rate = db.doc("mockResearchPersistence/bigballs-test-dispatch-rate");
const authority = db.doc("bigBallsUnattended/authority");

test("larger planner scope and deadline traversal preserve later warm work at exhausted quota", async () => {
  const base = Date.parse("2051-01-21T20:00:00Z");
  let time = base;
  const ownerUid = randomUUID();
  let first;
  const source = syntheticNativeSource({ now: () => time, anchor: base, rosterSizes: [2, 3, 7],
    beforeResponse(url) { if (url.pathname.endsWith("/" + first.id + "/profile")) throw new Error("offline unavailable"); } });
  first = [...source.groups[0].players].sort((a, b) => a.id.localeCompare(b.id))[0];
  const options = { db, ownerUid, HttpsError, mode: "prospective-test", now: source.now,
    serverTimestamp: () => Timestamp.fromMillis(time) };
  const store = createBigBallsStore(options);
  const { createBigBallsActions } = require("./bigballs-research");
  const actions = createBigBallsActions({ ...options, store, loadNative: native, enabled: () => true, transport: source.transport });
  const gates = { enabled: () => true, emergencyStop: () => false };
  const cold = await actions.planOffline();
  assert.equal(cold.scopeMaximum, 374);
  assert.equal(cold.upperEstimate, 374);
  assert.equal(cold.knownNewReservations, 2);
  assert.deepEqual(cold.unresolved, ["slate", "slate"]);
  assert.equal(source.counts.size, 0);
  const later = source.groups[2];
  const warm = [...later.players].sort((a, b) => a.id.localeCompare(b.id)).at(-1);
  const profiles = [
    { type: "fixtures", date: "2051-01-21" }, { type: "fixtures", date: "2051-01-22" },
    ...source.groups.flatMap(group => [group.teamId, group.away.id].map(teamId => ({ type: "roster", teamId, offset: 0 }))),
    { type: "profile", playerId: warm.id }, { type: "history", playerId: warm.id, season: later.upcoming.season },
    { type: "teamHistory", teamId: later.teamId, season: later.upcoming.season },
    ...later.historical.map(row => ({ type: "box", matchId: row.id }))
  ];
  for (const profile of profiles) await store.acquire(profile, 300_000, source.transport);
  await countAttempts("2051-01-21").update({ attempts: 895 });
  const mixed = await actions.planOffline();
  assert.ok(mixed.knownNewReservations > 0 && mixed.upperEstimate <= mixed.scopeMaximum);
  assert.ok(mixed.validCacheHits >= 30 && mixed.unresolved.includes("player_history"));
  assert.equal(mixed.immediatelyAvailable, 5);
  const firstDay = await actions.runOfflineWorker(gates, 8);
  const dayOne = firstDay.flatMap(item => item.forecasts);
  assert.equal(dayOne.length, 1);
  assert.equal(dayOne[0].playerId, warm.id);
  const prior = (await countAttempts("2051-01-21").get()).data();
  assert.equal(prior.attempts, 900);
  const states = await scope(ownerUid).collection("work").get();
  const deferred = states.docs.filter(row => row.get("state") === "deferred").length;
  assert.equal(deferred, 11);
  const committed = await scope(ownerUid).collection("forecasts").get();
  const frozen = committed.docs[0].get("nativePayload");
  time = Date.parse("2051-01-22T00:01:00Z");
  const secondDay = await actions.runOfflineWorker(gates, 16);
  const combined = [...dayOne, ...secondDay.flatMap(item => item.forecasts)];
  assert.equal(combined.length, 10);
  assert.ok(combined.every(row => row.markets.length === 8));
  assert.equal(new Set(combined.map(row => row.fixtureId)).size, 2);
  assert.deepEqual((await countAttempts("2051-01-21").get()).data(), prior);
  assert.equal((await committed.docs[0].ref.get()).get("nativePayload"), frozen);
  const finalWork = await scope(ownerUid).collection("work").get();
  const expired = finalWork.docs.filter(row => row.get("state") === "expired").length;
  assert.equal(expired, 2);
  assert.ok(source.counts.size <= cold.upperEstimate);
  console.log("Larger offline workload", JSON.stringify({ fixtureGroups: 3, eligiblePlayers: 12, dayOneCompleted: 1,
    dayOneDeferred: deferred, finalCompleted: combined.length, expired, canonicalRequests: source.counts.size,
    coldUpper: cold.upperEstimate, mixedUpper: mixed.upperEstimate, mixedKnown: mixed.knownNewReservations }));
});

test("trusted offline cutover and scheduling preserve holds, authority and deferred work", async () => {
  await rate.delete();
  const base = Date.parse("2050-03-27T23:59:50Z");
  let time = base;
  const now = () => time;
  const ownerUid = randomUUID();
  const serverTimestamp = () => Timestamp.fromMillis(time);
  const capability = {};
  const approved = new Set();
  const source = syntheticNativeSource({ now, anchor: base, playerCount: 2 });
  const blocked = [...source.groups[0].players].sort((a, b) => a.id.localeCompare(b.id))[0];
  const heldPath = requestPath({ type: "profile", playerId: blocked.id });
  const meter = measureFirestore(db);
  const options = { db: meter.db, ownerUid, HttpsError, serverTimestamp, now, capability, loadNative: native,
    offlineTransport: source.transport, verifyCutover(fingerprint, proposed) {
      return proposed === "firestore" && approved.has(fingerprint);
    } };
  const enabled = createUnattendedResearch({ ...options, enabled: () => true });
  const disabled = createUnattendedResearch(options);
  const at = () => ({ scheduledAt: time });
  assert.equal((await disabled.run(capability, at())).status, "disabled");
  await assert.rejects(enabled.run({}, at()), { code: "permission-denied" });
  assert.equal((await enabled.run(capability, at())).status, "quota_unready");
  await countAttempts("2050-03-27").set({ attempts: 1 });
  await rate.set({ reservations: [base - 1_000], holdUntil: base + 50_000 });
  const rows = [
    { source: "backend", suspended: true, drained: true, complete: true, holdUntil: 0,
      attempts: [{ id: hash("backend"), at: base - 1_000 }], holds: [] },
    { source: "commissioning", suspended: true, drained: true, complete: true, holdUntil: base + 60_000,
      attempts: [{ id: hash("commissioning"), at: base - 500 }], holds: [hash(heldPath)] },
    { source: "diagnostics", suspended: true, drained: true, complete: true, holdUntil: 0,
      attempts: [{ id: hash("diagnostics"), at: base - 300 }], holds: [] }
  ];
  const evidence = { datasetKind: "synthetic", through: base, sources: rows };
  const approve = value => { approved.add(hash(JSON.stringify(value))); return value; };
  await assert.rejects(enabled.importCutover(capability, "firestore", evidence), /independently verified/);
  const incomplete = approve({ ...evidence, sources: rows.slice(0, 2) });
  await assert.rejects(enabled.importCutover(capability, "firestore", incomplete), /Incomplete/);
  const stillActive = structuredClone(evidence);
  stillActive.sources[1].drained = false;
  await assert.rejects(enabled.importCutover(capability, "firestore", approve(stillActive)), /Unverified source inventory/);
  const conflict = structuredClone(evidence);
  conflict.sources[2].attempts[0].id = rows[1].attempts[0].id;
  await assert.rejects(enabled.importCutover(capability, "firestore", approve(conflict)), /Conflicting/);
  assert.equal((await countAttempts("2050-03-27").get()).get("attempts"), 1);
  approve(evidence);
  assert.deepEqual((await Promise.all([
    enabled.importCutover(capability, "firestore", evidence), enabled.importCutover(capability, "firestore", evidence)
  ])).sort(), [false, true]);
  await assert.rejects(enabled.importCutover(capability, "commissioning", evidence), /independently verified/);
  const alternate = approve({ ...evidence, sources: rows.map(row => ({ ...row, holdUntil: row.holdUntil + 1 })) });
  await assert.rejects(enabled.importCutover(capability, "firestore", alternate), /already admitted/);
  const frozen = (await countAttempts("2050-03-27").get()).data();
  assert.equal(frozen.attempts, 3);
  assert.equal(frozen.carryIn, 2);
  assert.deepEqual((await rate.get()).get("reservations"), [base - 1_000, base - 500, base - 300]);
  assert.equal((await rate.get()).get("holdUntil"), base + 60_000);
  assert.equal((await enabled.run(capability, at())).status, "stopped");
  await enabled.setStopped(capability, false);
  const duringCooldown = await enabled.run(capability, at());
  assert.equal(duringCooldown.status, "ran");
  assert.equal(duringCooldown.outcome.acquisition.committedReservations, 0);
  assert.equal(source.counts.size, 0);
  assert.equal((await enabled.run(capability, at())).status, "duplicate");
  time = duringCooldown.nextAt;
  // A missed trigger is admitted when delivered after its intended slot.
  const scheduledAt = base + 10_000;
  const parallel = await Promise.all([enabled.run(capability, { scheduledAt }), enabled.run(capability, { scheduledAt })]);
  assert.deepEqual(parallel.map(result => result.status).sort(), ["busy", "ran"]);
  let run = parallel.find(result => result.status === "ran");
  const totals = [run];
  const meteredStart = meter.counts();
  for (let i = 0; i < 12 && !totals.some(result => result.outcome.forecasts.length); i++) {
    time = run.nextAt;
    run = await enabled.run(capability, at());
    assert.equal(run.status, "ran");
    totals.push(run);
  }
  assert.equal(totals.flatMap(result => result.outcome.forecasts).length, 1);
  assert.ok(totals.flatMap(result => result.outcome.forecasts).every(item => item.markets.length === 8));
  assert.equal([...source.counts.keys()].some(url => url.endsWith(heldPath)), false);
  const stored = await scope(ownerUid).collection("forecasts").get();
  const payload = stored.docs[0].get("nativePayload");
  const store = createBigBallsStore({ ...options, mode: "prospective-test" });
  assert.equal((await store.getDisposition(source.matchId + ":" + blocked.id)).state, "held_uncertain");
  assert.deepEqual((await countAttempts("2050-03-27").get()).data(), frozen);
  assert.equal((await countAttempts("2050-03-28").get()).get("attempts"),
    totals.reduce((sum, item) => sum + item.outcome.acquisition.committedReservations, 0));

  // Create deferred work with the same shape emitted by the published worker.
  // Its wake time precedes the normal empty-scan discovery time.
  const lease = await store.claimDiscovery("continuation-rehearsal");
  const pending = source.matchId + ":" + blocked.id;
  const wake = time + 3 * 60_000;
  await store.checkpoint(lease.token, pending,
    { state: "deferred", reason: "unavailable", deadline: source.start - 600_000, nextEligibleAt: wake });
  await store.releaseDiscovery(lease.token, null);
  const idle = await enabled.run(capability, { scheduledAt: time - 1 });
  assert.equal(idle.status, "duplicate");
  const next = await authority.get();
  assert.ok(next.get("nextDiscoveryAt") > wake);
  time = wake;
  const resumed = await enabled.run(capability, at());
  assert.equal(resumed.status, "ran");
  assert.equal(resumed.outcome.more, false);
  assert.equal((await store.getDisposition(pending)).state, "held_uncertain");
  assert.equal((await stored.docs[0].ref.get()).get("nativePayload"), payload);

  await enabled.setStopped(capability, true);
  time += 60 * 60_000;
  assert.equal((await enabled.run(capability, at())).status, "stopped");
  await enabled.setStopped(capability, false);
  time = source.start + 60_000;
  const expired = await enabled.run(capability, at());
  assert.equal(expired.status, "ran");
  assert.equal(expired.outcome.forecasts.length, 0);
  assert.equal((await store.getDisposition(pending)).state, "expired");
  const afterEmpty = await enabled.run(capability, { scheduledAt: time + 1 }).catch(error => error);
  assert.equal(afterEmpty.code, "invalid-argument");
  time += 1;
  assert.equal((await enabled.run(capability, at())).status, "waiting");

  const evidenceDocs = await scope(ownerUid).collection("testEvidence").get();
  const resourceTotals = meter.counts();
  assert.ok(resourceTotals.documentReads > 0 && resourceTotals.committedWrites > 0);
  const stats = { firestoreRehearsal: resourceTotals, continuationOnly: Object.fromEntries(
    Object.entries(resourceTotals).map(([key, value]) => [key, value - meteredStart[key]])), invocations: totals.length, elapsedMs: totals.reduce((sum, row) => sum + row.telemetry.elapsedMs, 0),
    cpuMicroseconds: totals.reduce((sum, row) => sum + row.telemetry.cpuMicroseconds, 0),
    peakRssBytes: Math.max(...totals.map(row => row.telemetry.rssBytes)), reservations: source.counts.size,
    evidenceDocs: evidenceDocs.size, evidenceBytes: evidenceDocs.docs.reduce((sum, row) =>
      sum + Buffer.byteLength(JSON.stringify(row.data())), 0), forecastBytes: Buffer.byteLength(payload) };
  console.log("Unattended resource sample", JSON.stringify(stats));
});

test("durable stop revokes an in-flight runtime lease before new provider dispatch", async () => {
  let time = Date.parse("2052-10-27T00:59:50Z");
  const ownerUid = randomUUID();
  const capability = {};
  const source = syntheticNativeSource({ now: () => time });
  let admitted;
  const runtime = createUnattendedResearch({ db, ownerUid, HttpsError, capability, now: () => time,
    serverTimestamp: () => Timestamp.fromMillis(time), loadNative: native, offlineTransport: source.transport,
    enabled: () => true, async observe(stage) {
      if (stage !== "after_reservation") return;
      admitted = (await authority.get()).get("token");
      await runtime.setStopped(capability, true);
    } });
  await runtime.setStopped(capability, false);
  const result = await runtime.run(capability, { scheduledAt: time - 60_000 });
  assert.equal(result.outcome.acquisition.committedReservations, 1);
  assert.equal(result.outcome.acquisition.withoutDispatchIntent, 1);
  assert.equal(result.outcome.acquisition.dispatchAttempts, 0);
  assert.ok(admitted);
  assert.equal((await authority.get()).get("token"), null);
  assert.equal(source.counts.size, 0);
  assert.equal((await runtime.run(capability, { scheduledAt: time })).status, "stopped");
  await runtime.setStopped(capability, false);
  assert.equal((await runtime.run(capability, { scheduledAt: time })).status, "busy");
  const lisbon = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", dateStyle: "short", timeStyle: "short" });
  assert.match(lisbon.format(time), /01:59/);
  time += 20_000;
  assert.match(lisbon.format(time), /01:00/);
  assert.equal((await runtime.run(capability, { scheduledAt: time })).status, "busy");
  time += 25_000;
  const replaced = await runtime.run(capability, { scheduledAt: time });
  assert.equal(replaced.status, "ran");
  assert.equal(replaced.outcome.deferred, "held_uncertain");
  assert.equal(source.counts.size, 0);
});

test("quota and cooldown allow consecutive cache-only batches across Lisbon spring-forward", async t => {
  const { reserveAcquisition } = require("./mock-research-firestore");
  const marchEnd = new Date(Date.UTC(2053, 2, 31));
  const spring = Date.UTC(2053, 2, 31 - marchEnd.getUTCDay(), 0, 59, 50);
  for (const [index, restriction] of ["daily", "cooldown", "rolling"].entries()) await t.test(restriction, async () => {
    const base = spring + index * 86_400_000;
    let time = base;
    const ownerUid = randomUUID();
    const capability = {};
    const meter = measureFirestore(db);
    const source = syntheticNativeSource({ now: () => time, anchor: base, rosterSizes: [4, 4] });
    const options = { db: meter.db, ownerUid, HttpsError, now: source.now, mode: "prospective-test",
      serverTimestamp: () => Timestamp.fromMillis(time) };
    const cache = scope(ownerUid).collection("testEvidence");
    const day = new Date(base).toISOString().slice(0, 10);
    const profiles = [{ type: "fixtures", date: day }, ...source.groups.flatMap(group => [
      ...[group.teamId, group.away.id].map(teamId => ({ type: "roster", teamId, offset: 0 })),
      { type: "teamHistory", teamId: group.teamId, season: group.upcoming.season },
      ...group.players.flatMap(player => [{ type: "profile", playerId: player.id },
        { type: "history", playerId: player.id, season: group.upcoming.season }]),
      ...group.historical.map(row => ({ type: "box", matchId: row.id }))
    ])];
    for (const profile of profiles) {
      const receipt = await source.transport(profile, randomUUID());
      await cache.doc(hash(requestPath(profile))).set({ datasetKind: "synthetic", state: "ready", payload: JSON.stringify(receipt) });
    }
    const daily = countAttempts(day);
    await daily.set({ attempts: restriction === "daily" ? 900 : 40 });
    await rate.set({ reservations: restriction === "rolling" ? Array(85).fill(base - 1000) : [],
      holdUntil: restriction === "cooldown" ? base + 3_600_000 : 0 });
    const original = (await daily.get()).data();
    const store = createBigBallsStore(options);
    if (restriction === "daily") {
      const cold = { type: "box", matchId: randomUUID() };
      await assert.rejects(store.acquire(cold, 0, () => assert.fail("Legacy store dispatched")),
        { code: "permission-denied" });
      await assert.rejects(db.runTransaction(transaction => reserveAcquisition({ db, transaction,
        kind: "bigballs-test", time, serverTimestamp: options.serverTimestamp, rateControlled: true })),
        { code: "permission-denied" });
    }
    const lease = await store.claimDiscovery("test-seed-deferred");
    const wake = base + 120_000;
    for (const player of source.groups[1].players) await store.checkpoint(lease.token,
      source.groups[1].upcoming.id + ":" + player.id, {
        state: "deferred", reason: "test_due", deadline: Date.parse(source.groups[1].upcoming.kickoff_utc) - 600_000, nextEligibleAt: wake
      });
    await store.releaseDiscovery(lease.token, null);
    let dispatches = 0;
    const runtime = createUnattendedResearch({ ...options, capability, enabled: () => true,
      loadNative: native, offlineTransport() { dispatches++; assert.fail("Cache-only dispatch"); } });
    await runtime.setStopped(capability, false);
    const before = meter.counts();
    const first = await runtime.run(capability, { scheduledAt: base - 60_000 });
    assert.equal(first.status, "ran");
    assert.equal(first.cacheOnly, true);
    assert.equal(first.outcome.forecasts.length, 4);
    assert.equal(first.outcome.acquisition.committedReservations, 0);
    assert.equal(first.nextAt, wake);
    assert.equal((await runtime.run(capability, { scheduledAt: base - 60_000 })).status, "duplicate");
    const persisted = await scope(ownerUid).collection("forecasts").get();
    const frozen = new Map(persisted.docs.map(row => [row.id, row.get("nativePayload")]));
    time = wake;
    if (restriction === "rolling") await rate.update({ reservations: Array(85).fill(time - 1000) });
    if (index === 0) {
      const lisbon = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Lisbon", timeStyle: "short" });
      assert.equal(lisbon.format(base), "00:59");
      assert.equal(lisbon.format(time), "02:01");
    }
    const second = await runtime.run(capability, { scheduledAt: time - 30_000 });
    assert.equal(second.status, "ran");
    assert.equal(second.cacheOnly, true);
    assert.equal(second.outcome.forecasts.length, 4);
    assert.ok(second.outcome.forecasts.every(row => row.markets.length === 8));
    assert.equal(second.outcome.acquisition.committedReservations, 0);
    assert.equal(dispatches, 0);
    assert.deepEqual((await daily.get()).data(), original);
    const final = await scope(ownerUid).collection("forecasts").get();
    assert.equal(final.size, 8);
    for (const row of final.docs) if (frozen.has(row.id)) assert.equal(row.get("nativePayload"), frozen.get(row.id));
    const metrics = Object.fromEntries(Object.entries(meter.counts()).map(([key, value]) => [key, value - before[key]]));
    console.log("Cache-only coordinator", restriction, JSON.stringify({ forecasts: final.size, dispatches,
      reservations: 0, reads: metrics.documentReads, writes: metrics.committedWrites, transactions: metrics.transactions,
      retries: metrics.transactionRetries }));
  });
});

test("bounded continuation drains multiple expired prefixes and exposes later deferred work", async () => {
  let time = Date.parse("2054-01-21T20:00:00Z");
  const ownerUid = randomUUID();
  const capability = {};
  const source = syntheticNativeSource({ now: () => time, anchor: time, multi: true });
  const meter = measureFirestore(db);
  const options = { db: meter.db, ownerUid, HttpsError, now: source.now, mode: "prospective-test",
    serverTimestamp: () => Timestamp.fromMillis(time) };
  const store = createBigBallsStore(options);
  const due = time + 60_000;
  const work = scope(ownerUid).collection("work");
  const batch = db.batch();
  function add(key, state, deadline, nextEligibleAt) {
    batch.set(work.doc(hash(key)), { key, state, deadline, nextEligibleAt, expiresAt: deadline });
  }
  for (let i = 0; i < 53; i++) add("expired-" + i, "deferred", time - 1_000 - i, time - 60_000 - i);
  for (const [i, group] of source.groups.entries()) add(group.upcoming.id + ":" + group.players[0].id,
    "deferred", Date.parse(group.upcoming.kickoff_utc) - 600_000, due + i * 120_000);
  add("held", "held_uncertain", time + 9 * 3_600_000, null);
  await batch.commit();
  const runtime = createUnattendedResearch({ ...options, capability, enabled: () => true, loadNative: native,
    offlineTransport: source.transport });
  await runtime.setStopped(capability, false);
  const readsBefore = meter.counts().documentReads;
  const initial = await store.continuation();
  assert.equal(initial.truncated, true);
  assert.equal(initial.actionable, 0);
  assert.ok(initial.nextAt < time);
  let result;
  for (let i = 0; i < 3; i++) {
    // Every delivered event was scheduled before the simulated missed slot.
    result = await runtime.run(capability, { scheduledAt: time - 30_000 });
    assert.equal(result.status, "ran");
    assert.equal(result.continuationTruncated, i === 0);
    time = result.nextAt;
  }
  assert.equal(result.continuationTruncated, false);
  assert.equal((await work.where("state", "==", "expired").get()).size, 53);
  assert.equal((await work.doc(hash("held")).get()).get("state"), "held_uncertain");
  assert.ok(result.unresolved > 0 || result.outcome.forecasts.length > 0);
  console.log("Bounded queue rehearsal", JSON.stringify({ expired: 53, eligibleSlots: 2, held: 1,
    accumulatedWork: 56, invocations: 3, meteredReads: meter.counts().documentReads - readsBefore }));
});

test("a terminated coordinator resumes in a new process after its lease expires", async t => {
  const { fork } = require("node:child_process");
  const { once } = require("node:events");
  const { join } = require("node:path");
  const path = join(__dirname, "synthetic-bigballs-worker-child.cjs");
  for (const [index, boundary] of ["after_coordinator_admission", "during_dispatch"].entries()) await t.test(boundary,
    { timeout: 55_000 }, async () => {
      const owner = randomUUID();
      const base = Date.parse("2055-02-01T23:59:30Z") + index * 2 * 86_400_000;
      const day = new Date(base).toISOString().slice(0, 10);
      await authority.update({ stopped: false, token: null, until: 0, notBefore: 0, nextDiscoveryAt: 0 });
      const daily = countAttempts(day);
      const worker = (time, stage) => fork(path, [owner, String(base), String(time), stage, "coordinator"],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const message = child => new Promise((resolve, reject) => {
        const timeout = setTimeout(() => { child.kill(); reject(new Error("Coordinator barrier timeout")); }, 45_000);
        child.once("message", data => { clearTimeout(timeout); resolve(data); });
        child.once("error", error => { clearTimeout(timeout); reject(error); });
        child.once("exit", (code, signal) => { clearTimeout(timeout); reject(new Error("Coordinator exited early: " + code + "/" + signal)); });
      });
      const original = worker(base, boundary);
      let restarted;
      try {
        const reached = await message(original);
        assert.equal(reached.stage, boundary);
        const ended = once(original, "exit");
        original.kill("SIGKILL");
        await ended;
        const prior = (await daily.get()).data();
        const target = await daily.collection("attempts").where("requestKey", "==", hash(reached.identity)).get();
        const ambiguous = boundary === "during_dispatch";
        assert.deepEqual(target.docs.map(doc => doc.get("state")), ambiguous ? ["dispatch_intent"] : []);
        assert.ok((await authority.get()).get("until") > base);
        restarted = worker(base + 45_000, "none");
        const finished = once(restarted, "exit");
        const result = await message(restarted);
        assert.deepEqual(await finished, [0, null]);
        assert.equal(result.stage, "done");
        assert.equal(result.sentTarget, ambiguous ? 0 : 1);
        assert.equal(result.forecasts, ambiguous ? 1 : 2);
        assert.equal(result.disposition, ambiguous ? "held_uncertain" : "completed");
        assert.deepEqual((await daily.get()).data(), prior);
        assert.equal((await scope(owner).collection("forecasts").get()).size, result.forecasts);
        console.log("Coordinator restart", boundary, JSON.stringify({ forecasts: result.forecasts,
          targetRedispatches: result.sentTarget, oldDayReservations: prior?.attempts ?? 0 }));
      } finally {
        for (const child of [original, restarted]) if (child && child.exitCode === null && child.signalCode === null) child.kill();
      }
    });
});
