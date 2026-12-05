"use strict";

const assert = require("node:assert/strict");
const { initializeApp, deleteApp } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createGenuineResearchRuntime } = require("./bigballs-genuine-runtime");
const { syntheticNativeSource } = require("./synthetic-bigballs-fixture.cjs");

async function main() {
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || "", /^127\.0\.0\.1:[0-9]+$/);
  const input = JSON.parse(Buffer.from(process.argv[2], "base64url").toString("utf8"));
  const app = initializeApp({ projectId:"demo-nba-statistical-research" });
  const now = () => input.time;
  try {
    let targetPath;
    async function pause(stage) {
      if (stage !== input.barrier) return;
      await new Promise(resolve => process.send({ stage, targetPath }, resolve));
      await new Promise(() => {});
    }
    const source = syntheticNativeSource({ now, anchor:input.anchor, seed:input.ownerUid, playerCount:2,
      beforeResponse(url) { if (url.pathname === targetPath) return pause("during_wire"); } });
    const first = [...source.groups[0].players].sort((a,b)=>a.id.localeCompare(b.id))[0];
    targetPath = "/v1/players/" + first.id + "/profile";
    const runtime = createGenuineResearchRuntime({
      db:getFirestore(app,"genuine-composition-rehearsal"), scope:input.scope, verifierKey:input.publicKey,
      keyId:"synthetic-key", HttpsError, now, ownerUid:input.ownerUid, enabled:()=>true,
      syntheticFetch:source.offlineFetch, serverTimestamp:()=>Timestamp.fromMillis(now()),
      loadNative:()=>import("./research-models/tools/bigballs-backend-native.mjs"), observe:pause,
      verifyRuntimeIdentity:()=>({ projectId:input.scope.projectId, principal:input.scope.runtimePrincipal, release:input.scope.release }),
      verifyIdToken(oidc, aud) {
        assert.equal(oidc,"synthetic");
        const t=Math.floor(now()/1000);
        return { aud, iss:"https://accounts.google.com", sub:input.scope.schedulerSubject, email:input.scope.schedulerEmail,
          email_verified:true, iat:t-1, exp:t+600 };
      }
    });
    const result = await runtime.run({ oidc:"synthetic", scheduledAt:input.time, job:input.scope.job, envelope:input.envelope });
    process.send({ stage:"done", status:result.status, targetPath, targetDispatches:[...source.counts.keys()]
      .filter(x=>x.endsWith(targetPath)).length, totalDispatches:source.counts.size,
      reservations:result.outcome?.acquisition.committedReservations ?? 0 });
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
