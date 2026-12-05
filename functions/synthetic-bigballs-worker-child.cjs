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
  const [ownerUid, base, current, boundary] = process.argv.slice(2);
  const now = () => Number(current);
  const app = initializeApp({ projectId: "demo-nba-statistical-research" });
  try {
    let identity;
    let key;
    const pause = async (stage, subject) => {
      if (stage !== boundary || (subject !== identity && subject !== key)) return;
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
    const batches = await actions.runOfflineWorker({ enabled: () => true, emergencyStop: () => false }, 12);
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
