"use strict";

const assert = require("node:assert/strict");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createBigBallsActions } = require("./bigballs-research");
const { createBigBallsStore } = require("./bigballs-research-store");
const { requestPath } = require("./bigballs-transport");
const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");

async function main() {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || "", /^127\.0\.0\.1:[0-9]+$/);
  const [ownerUid, base, current, boundary, mode] = process.argv.slice(2);
  let time = Number(current);
  const now = () => time;
  const app = initializeApp({ projectId: "demo-nba-statistical-research" });
  try {
    let identity;
    let key;
    const pause = async (stage, subject) => {
      if (stage !== boundary || (stage !== "after_coordinator_admission" && subject !== identity && subject !== key)) return;
      await new Promise(resolve => process.send({ stage, key, identity }, resolve));
      await new Promise(() => {});
    };
    const source = syntheticNativeSource({ now, anchor: Number(base), seed: ownerUid,
      playerCount: 2, beforeResponse: url => pause("during_dispatch", url.pathname + url.search) });
    const first = [...source.groups[0].players].sort((a, b) => a.id.localeCompare(b.id))[0];
    identity = requestPath({ type: "profile", playerId: first.id });
    key = source.matchId + ":" + first.id;
    const config = { db: getFirestore(app), ownerUid, HttpsError, mode: "prospective-test",
      now, serverTimestamp: () => Timestamp.fromMillis(now()), observe: pause };
    const store = createBigBallsStore(config);
    const acquire = store.acquire;
    store.acquire = async (profile, ...args) => {
      await pause("before_reservation", requestPath(profile));
      return acquire(profile, ...args);
    };
    const actions = createBigBallsActions({ ...config, store, enabled: () => true,
      transport: source.transport, loadNative: () => import("./research-models/tools/bigballs-backend-native.mjs") });
    const batches = [];
    if (mode === "coordinator") {
      const { createUnattendedResearch } = require("./bigballs-unattended");
      const capability = {};
      const runtime = createUnattendedResearch({ ...config, capability, enabled: () => true,
        offlineTransport: source.transport, loadNative: () => import("./research-models/tools/bigballs-backend-native.mjs") });
      for (let i = 0; i < 12; i++) {
        const run = await runtime.run(capability, { scheduledAt: time });
        assert.equal(run.status, "ran");
        batches.push(run.outcome);
        if (!run.outcome.more) break;
        time = run.nextAt;
      }
    } else batches.push(...await actions.runOfflineWorker({ enabled: () => true, emergencyStop: () => false }, 12));
    process.send({ stage: "done", key, identity, forecasts: batches.flatMap(batch => batch.forecasts).length,
      sentTarget: [...source.counts.keys()].filter(path => path.endsWith(identity)).length,
      disposition: (await store.getDisposition(key))?.state ?? null });
  } finally {
    await deleteApp(app);
    process.disconnect();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
