"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { generateKeyPairSync, sign, createHash } = require("node:crypto");
const { createGenuineResearchRuntime } = require("./bigballs-genuine-runtime");
const { requiredNumbers } = require("./bigballs-genuine-authority");

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

test("production-compatible scope never binds network or writes while activation is withheld", async () => {
  const now = Date.parse("2026-12-05T12:00:00Z");
  const seconds = now / 1000;
  const projectId = "nba-betting-tracker-3979d";
  const hash = value => createHash("sha256").update(value).digest("hex");
  const db = { projectId, doc() { return {}; }, runTransaction() { assert.fail("Production-shaped write attempted"); } };
  const scope = { projectId, runtimePrincipal:"synthetic-runtime", schedulerSubject:"synthetic-scheduler",
    schedulerEmail:"synthetic-scheduler@example.test", audience:"https://synthetic-target.example.test/",
    providerScope:hash("synthetic-account"), authorityId:hash("synthetic-authority"), release:hash("release"),
    job:"synthetic-job", secretBinding:"synthetic-binding" };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = Buffer.from(JSON.stringify({ type:"bigballs-activation-v1", ...scope, cutoverSha256:hash("cutover"),
    ownerApprovalSha256:hash("approval"), legacySuspendedAndDrained:true, revocation:"durable-stop-and-retire",
    notBefore:now-60000, expiresAt:now+3600000, maxAdmissions:2, profiles:["fixtures"], limits:requiredNumbers }));
  const event = { oidc:"synthetic", scheduledAt:now, job:scope.job, envelope:{
    keyId:"synthetic", payload:raw.toString("base64url"), signature:sign(null,raw,privateKey).toString("base64url") } };
  const options = { db, scope, verifierKey:publicKey, keyId:"synthetic", HttpsError, ownerUid:"synthetic-owner", now:()=>now,
    verifyRuntimeIdentity:()=>({ projectId, principal:scope.runtimePrincipal, release:scope.release }),
    verifyIdToken:()=>({ iss:"https://accounts.google.com", sub:scope.schedulerSubject, email:scope.schedulerEmail,
      email_verified:true, aud:scope.audience, iat:seconds-1, exp:seconds+300 }) };
  assert.deepEqual(await createGenuineResearchRuntime(options).run(event), { status:"disabled" });
  assert.deepEqual(await createGenuineResearchRuntime({ ...options, enabled:()=>true }).run(event), { status:"transport_unbound" });
  assert.throws(()=>createGenuineResearchRuntime({ ...options, syntheticFetch(){ assert.fail("Production transport"); } }),/scope/);
});
