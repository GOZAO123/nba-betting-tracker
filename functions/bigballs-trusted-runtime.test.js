"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { prepareGenuineRuntime, profile } = require("./bigballs-trusted-runtime");

class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

test("production-compatible inspection is trusted, disabled by default and has no genuine transport binding", async () => {
  const time = Date.parse("2026-12-05T12:00:00Z");
  const principal = {};
  const fingerprint = "a".repeat(64);
  let reads = 0;
  let proof;
  const db = { projectId: "nba-betting-tracker-3979d", doc(path) {
    assert.equal(path, "bigBallsTrustedRuntime/genuine-readiness");
    return { async get() { reads++; return { data: () => proof }; } };
  } };
  const config = { db, HttpsError, now: () => time, authorizeRuntime: async identity => identity === principal,
    expectedProofFingerprint: fingerprint };
  const event = { scheduleTime: new Date(time).toISOString() };
  await assert.rejects(prepareGenuineRuntime(config)({}, event), { code: "permission-denied" });
  assert.equal((await prepareGenuineRuntime(config)(principal, event)).status, "disabled");
  assert.equal(reads, 0);
  const inspect = prepareGenuineRuntime({ ...config, enabled: () => true });
  assert.equal((await inspect(principal, { scheduledAt: time - 1 })).status, "invalid_slot");
  assert.equal((await inspect(principal, event)).status, "authority_unready");
  proof = { kind: "genuine_commissioning_readiness_v1", status: "reviewed", stopped: false, fingerprint, validUntil: time + 60_000,
    gates: Object.fromEntries(["providerAuthorization", "senderInventory", "legacySuspensionAndDrain",
      "timestampedCarryIn", "mandatorySharedAuthority", "runtimeIdentity", "leastPrivilege", "secretBinding",
      "costAcceptance", "deploymentAuthorization", "schedulerAuthorization"].map(name => [name, true])) };
  proof.gates.costAcceptance = false;
  assert.equal((await inspect(principal, event)).status, "authority_unready");
  proof.gates.costAcceptance = true;
  proof.fingerprint = "b".repeat(64);
  assert.equal((await inspect(principal, event)).status, "authority_unready");
  proof.fingerprint = fingerprint;
  assert.equal((await inspect(principal, event)).status, "transport_unbound");
  assert.equal(reads, 4);
  assert.equal(profile.schedule, "*/15 * * * *");
  assert.equal(profile.minInstances, 0);
  assert.equal(profile.maxInstances, 1);
  assert.equal(profile.concurrency, 1);
  assert.throws(() => prepareGenuineRuntime({ ...config, db: { projectId: "unexpected" } }), /scope/);
});
