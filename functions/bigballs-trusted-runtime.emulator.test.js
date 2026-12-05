"use strict";

const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { createHash, randomUUID } = require("node:crypto");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createCostControlledRehearsal, profile } = require("./bigballs-trusted-runtime");
const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");
const { measureFirestore } = require("./synthetic-bigballs-meter.cjs");
const { requestPath } = require("./bigballs-transport");

assert.match(process.env.FIRESTORE_EMULATOR_HOST || "", /^127\.0\.0\.1:[0-9]+$/);
const app = initializeApp({ projectId: "demo-nba-statistical-research" }, "commissioning-rehearsal");
const db = getFirestore(app, "commissioning-rehearsal");
after(() => deleteApp(app));
const hash = text => createHash("sha256").update(text).digest("hex");
const native = () => import("./research-models/tools/bigballs-backend-native.mjs");

test("commissioning precharges resource credits, measures idle and retry overhead and caps genuine-shaped synthetic acquisitions", async () => {
  let time = Date.parse("2056-01-21T18:00:00Z");
  const base = time;
  const capability = {};
  const meter = measureFirestore(db);
  const ownerUid = randomUUID();
  const source = syntheticNativeSource({ now: () => time, anchor: base, playerCount: 2 });
  const snapshots = new Set();
  const options = { db: meter.db, HttpsError, capability, now: () => time, ownerUid, loadNative: native,
    offlineTransport: source.transport, serverTimestamp: () => Timestamp.fromMillis(time),
    verifyCutover(fingerprint, authority) { return authority === "firestore" && snapshots.has(fingerprint); } };
  const disabled = createCostControlledRehearsal(options);
  const enabled = createCostControlledRehearsal({ ...options, enabled: () => true });
  const at = () => ({ scheduledAt: time });
  assert.equal((await disabled.run(capability, at())).status, "disabled");
  await assert.rejects(enabled.run({}, at()), { code: "permission-denied" });
  assert.equal((await enabled.run(capability, { scheduledAt: time - 1 })).status, "invalid_slot");
  assert.equal(meter.counts().documentReads, 0);

  const carryIn = { datasetKind: "synthetic", through: time, sources: [
    { source: "backend", suspended: true, drained: true, complete: true, holdUntil: 0, attempts: [], holds: [] },
    { source: "commissioning", suspended: true, drained: true, complete: true, holdUntil: 0,
      attempts: [{ id: hash("carried"), at: time - 1000 }], holds: [] },
    { source: "diagnostics", suspended: true, drained: true, complete: true, holdUntil: 0, attempts: [], holds: [] }
  ] };
  assert.equal((await enabled.run(capability, at())).status, "authority_unready");
  await assert.rejects(enabled.importCutover(capability, "firestore", carryIn), /independently verified/);
  snapshots.add(hash(JSON.stringify(carryIn)));
  assert.equal(await enabled.importCutover(capability, "firestore", carryIn), true);
  assert.equal(await enabled.importCutover(capability, "firestore", carryIn), false);
  assert.equal((await enabled.run(capability, at())).status, "stopped");
  await enabled.setStopped(capability, false);

  const before = meter.counts();
  const first = await enabled.run(capability, at());
  assert.equal(first.status, "ran");
  assert.equal(first.outcome.acquisition.committedReservations, 8);
  assert.equal(first.admission.readUnits, 6000);
  assert.equal(first.admission.payloadUnits, 8 * 1024 * 1024);
  const afterFirst = meter.counts();
  for (let i=0;i<5;i++) assert.equal((await enabled.run(capability, at())).status, "duplicate");
  const afterRetries = meter.counts();
  assert.equal(afterRetries.documentReads - afterFirst.documentReads, 5);
  assert.equal(afterRetries.committedWrites, afterFirst.committedWrites);
  time += 15 * 60_000;
  const second = await enabled.run(capability, at());
  assert.equal(second.status, "ran");
  assert.equal(second.admission.readUnits, 11000);
  assert.equal(second.admission.writeUnits, 1500);
  assert.equal(second.outcome.acquisition.committedReservations, 3);
  assert.equal(second.quota.attempts, 12);
  assert.equal(second.quota.dailyRemaining, 0);
  const daily = db.doc("mockResearchPersistence/accounting-bigballs-test-2056-01-21");
  const frozen = (await daily.get()).data();
  assert.equal(frozen.carryIn, 1);
  time += 45 * 60_000;
  const beforeDenied = meter.counts();
  assert.equal((await enabled.run(capability, at())).status, "daily_operational_budget");
  const afterDenied = meter.counts();
  assert.equal(afterDenied.documentReads - beforeDenied.documentReads, 3);
  assert.equal(afterDenied.committedWrites, beforeDenied.committedWrites);
  assert.deepEqual((await daily.get()).data(), frozen);
  assert.equal(source.counts.size <= 11, true);

  time += 24 * 3_600_000;
  const warmUid = randomUUID();
  const warmSource = syntheticNativeSource({ now: () => time, anchor: time });
  const group = warmSource.groups[0];
  const warmProfiles = [{ type: "fixtures", date: "2056-01-22" }, { type: "fixtures", date: "2056-01-23" },
    { type: "roster", teamId: group.teamId, offset: 0 }, { type: "roster", teamId: group.away.id, offset: 0 },
    { type: "profile", playerId: warmSource.playerId }, { type: "history", playerId: warmSource.playerId, season: group.upcoming.season },
    { type: "teamHistory", teamId: group.teamId, season: group.upcoming.season },
    ...group.historical.map(row => ({ type: "box", matchId: row.id }))];
  const root = db.collection("bigBallsResearchPersistence").doc(hash("prospective-test:" + warmUid));
  for (const profile of warmProfiles) {
    const receipt = await warmSource.transport(profile, randomUUID());
    await root.collection("testEvidence").doc(hash(requestPath(profile))).set({
      datasetKind: "synthetic", state: "ready", payload: JSON.stringify(receipt)
    });
  }
  await db.doc("mockResearchPersistence/accounting-bigballs-test-2056-01-22").set({ attempts: 12 });
  const warm = createCostControlledRehearsal({ ...options, ownerUid: warmUid, enabled: () => true,
    offlineTransport: () => assert.fail("Restricted warm admission dispatched") });
  const beforeWarm = meter.counts();
  const cached = await warm.run(capability, at());
  assert.equal(cached.status, "ran");
  assert.equal(cached.cacheOnly, true);
  assert.equal(cached.outcome.forecasts.length, 1);
  assert.equal(cached.outcome.forecasts[0].markets.length, 8);
  assert.equal(cached.outcome.acquisition.committedReservations, 0);
  assert.equal(cached.outcome.acquisition.dispatchAttempts, 0);
  const afterWarm = meter.counts();
  const evidenceDocs = await root.collection("testEvidence").get();
  const forecastDocs = await root.collection("forecasts").get();
  const storage = { evidenceDocuments: evidenceDocs.size, evidencePayloadBytes: evidenceDocs.docs.reduce((sum, doc) =>
    sum + Buffer.byteLength(doc.get("payload")), 0), storedForecastBytes: Buffer.byteLength(forecastDocs.docs[0].get("nativePayload")) };
  console.log("Warm commissioning sample", JSON.stringify({ ...storage, reads: afterWarm.documentReads - beforeWarm.documentReads,
    writes: afterWarm.committedWrites - beforeWarm.committedWrites, cacheHits: cached.outcome.acquisition.cacheHits,
    reservationCount: cached.outcome.acquisition.committedReservations, forecastCount: cached.outcome.forecasts.length }));
  const control = db.doc("bigBallsTrustedRuntime/synthetic-commissioning");
  await control.update({ payloadUnits: profile.lifetimePayloadAdmissionBytes });
  time += 24 * 3_600_000;
  assert.equal((await enabled.run(capability, at())).status, "storage_admission_budget");
  assert.equal((await control.get()).get("payloadUnits"), profile.lifetimePayloadAdmissionBytes);
  await control.update({ payloadUnits: "corrupt" });
  assert.equal((await enabled.run(capability, at())).status, "operational_ledger_invalid");
  assert.deepEqual((await daily.get()).data(), frozen);
  const stats = Object.fromEntries(Object.entries(afterDenied).map(([key, value]) => [key, value - before[key]]));
  console.log("Cost-controlled commissioning sample", JSON.stringify({ ...stats,
    admittedBatches: 2, duplicateInvocations: 5, dailyDenials: 1, durableProviderReservations: frozen.attempts, offWindowAndUnauthorizedDocumentReads: 0,
    duplicateDocumentReads: 5, dailyDenialDocumentReads: 3,
    productiveElapsedMs: first.telemetry.elapsedMs + second.telemetry.elapsedMs }));
});
