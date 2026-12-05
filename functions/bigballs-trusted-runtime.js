"use strict";

const { randomUUID } = require("node:crypto");
const { createUnattendedResearch } = require("./bigballs-unattended");
const { authorityRef } = require("./mock-research-firestore");

const intervalMs = 15 * 60_000;
const budgetMs = 20_000;
const leaseMs = 40_000;
const maxDelayMs = 2 * 60 * 60_000;
const MiB = 1024 * 1024;
const profile = Object.freeze({
  schedule: "*/15 * * * *", timeZone: "Etc/UTC", region: "europe-west1",
  minInstances: 0, maxInstances: 1, concurrency: 1, memory: "256MiB", cpu: 1,
  maxSlotsPerPacificDay: 96, dailyReadTarget: 15_000, dailyWriteTarget: 5_000,
  scheduledReadProvision: 1_000, scheduledWriteProvision: 500,
  readsPerBatch: 5_000, writesPerBatch: 500, batchPayloadBytes: 8 * MiB,
  lifetimePayloadAdmissionBytes: 64 * MiB, commissioningReservationsPerUtcDay: 12, budgetMs
});
const strictTime = value => Number.isSafeInteger(value) && value >= 0;
const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles",
  year: "numeric", month: "2-digit", day: "2-digit" });
const gates = ["providerAuthorization", "senderInventory", "legacySuspensionAndDrain", "timestampedCarryIn",
  "mandatorySharedAuthority", "runtimeIdentity", "leastPrivilege", "secretBinding",
  "costAcceptance", "deploymentAuthorization", "schedulerAuthorization"];

function eventSlot(event, time) {
  const source = event?.scheduleTime;
  const at = typeof source === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00(?:\.0{1,3})?Z$/.test(source)
    ? Date.parse(source) : source === undefined ? event?.scheduledAt : NaN;
  if (typeof source === "string" && strictTime(at) &&
      (new Date(at).toISOString().slice(0, 16) !== source.slice(0, 16) ||
       (event.scheduledAt !== undefined && event.scheduledAt !== at))) return null;
  return strictTime(at) && strictTime(time) && at <= time && time - at <= maxDelayMs &&
    at % intervalMs === 0 ? at : null;
}

function productionProofValid(proof, now) {
  return proof?.kind === "genuine_commissioning_readiness_v1" && proof?.status === "reviewed" && proof?.stopped === false &&
    /^[a-f0-9]{64}$/.test(proof.fingerprint) &&
    strictTime(proof.validUntil) && proof.validUntil > now &&
    gates.every(name => proof.gates?.[name] === true);
}

// A deployment entry point has deliberately not been registered. This factory
// may be composed by a trusted server adapter; it has no transport argument.
function prepareGenuineRuntime({ db, HttpsError, authorizeRuntime, expectedProofFingerprint,
  enabled = () => false, now = Date.now }) {
  if (db.projectId !== "nba-betting-tracker-3979d" ||
      process.env.FIRESTORE_EMULATOR_HOST) throw new Error("Invalid genuine runtime scope.");
  return async function inspectScheduledAdmission(principal, event) {
    if (await authorizeRuntime?.(principal) !== true) throw new HttpsError("permission-denied", "Trusted invocation required.");
    if (!enabled()) return { status: "disabled" };
    const time = now();
    if (eventSlot(event, time) === null) return { status: "invalid_slot" };
    if (!/^[a-f0-9]{64}$/.test(expectedProofFingerprint ?? "")) return { status: "authority_unready" };
    const state = await db.doc("bigBallsTrustedRuntime/genuine-readiness").get();
    const proof = state.data();
    if (!productionProofValid(proof, now()) || proof.fingerprint !== expectedProofFingerprint) return { status: "authority_unready" };
    return { status: "transport_unbound" };
  };
}

function createCostControlledRehearsal({ db, HttpsError, capability, now = Date.now, enabled = () => false, elapsed = () => performance.now(), ...options }) {
  if (db.projectId !== "demo-nba-statistical-research" ||
      !/^127\.0\.0\.1:[0-9]+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
    throw new Error("Cost-control rehearsal requires the loopback emulator.");
  }
  const makeCoordinator = allowed => createUnattendedResearch({ ...options, db, HttpsError, capability, enabled: allowed, now, elapsed,
    commissioningDailyLimit: profile.commissioningReservationsPerUtcDay });
  const coordinator = makeCoordinator(enabled);
  const control = db.doc("bigBallsTrustedRuntime/synthetic-commissioning");
  const days = db.collection("bigBallsTrustedRuntimeDays");
  function trusted(presented) {
    if (!capability || presented !== capability) throw new HttpsError("permission-denied", "Trusted invocation required.");
  }

  async function run(presented, event) {
    trusted(presented);
    if (!enabled()) return { status: "disabled" };
    const started = elapsed();
    const time = now();
    const slot = eventSlot(event, time);
    if (slot === null) return { status: "invalid_slot" };
    const token = randomUUID();
    const bucket = days.doc(day.format(time));
    const admission = await db.runTransaction(async tx => {
      const current = await tx.get(control);
      const old = current.data() ?? {};
      if (current.exists && ![old.until, old.lastSlot, old.payloadUnits, old.nextAt].every(strictTime)) {
        return { status: "operational_ledger_invalid" };
      }
      if ((old.until ?? 0) > now()) return { status: "busy" };
      if (slot <= (old.lastSlot ?? -1)) return { status: "duplicate" };
      if ((old.nextAt ?? 0) > now()) return { status: "waiting", nextAt: old.nextAt };
      const authority = await tx.get(authorityRef(db));
      if (authority.get("authority") !== "firestore" ||
          authority.get("commissioningDailyLimit") !== profile.commissioningReservationsPerUtcDay) return { status: "authority_unready" };
      if (authority.get("stopped") !== false) return { status: "stopped" };
      if (authority.get("until") > now()) return { status: "busy" };
      const currentDay = await tx.get(bucket);
      const daily = currentDay.data() ?? {};
      if (currentDay.exists && ![daily.slots, daily.readUnits, daily.writeUnits].every(strictTime)) {
        return { status: "operational_ledger_invalid" };
      }
      const slots = (daily.slots ?? 0) + 1;
      const reads = (daily.readUnits ?? profile.scheduledReadProvision) + profile.readsPerBatch;
      const writes = (daily.writeUnits ?? profile.scheduledWriteProvision) + profile.writesPerBatch;
      const bytes = (old.payloadUnits ?? 0) + profile.batchPayloadBytes;
      if (slots > profile.maxSlotsPerPacificDay || reads > profile.dailyReadTarget || writes > profile.dailyWriteTarget) {
        return { status: "daily_operational_budget" };
      }
      if (bytes > profile.lifetimePayloadAdmissionBytes) return { status: "storage_admission_budget" };
      if (!enabled() || elapsed() - started >= profile.budgetMs) return { status: "admission_expired" };
      tx.set(bucket, { slots, readUnits: reads, writeUnits: writes });
      tx.set(control, { token, until: now() + leaseMs, lastSlot: slot, payloadUnits: bytes, nextAt: old.nextAt ?? 0 });
      return { status: "admitted", readUnits: reads, writeUnits: writes, payloadUnits: bytes };
    });
    if (admission.status !== "admitted") return admission;

    // Unfinished reservations remain charged. Expiry permits a later slot,
    // while the coordinator independently fences its own shared execution.
    const invocation = makeCoordinator(() => enabled() && elapsed() - started < profile.budgetMs);
    const result = await invocation.run(presented, { scheduledAt: slot });
    const nextAt = result.status === "ran" && strictTime(result.nextAt) ? result.nextAt :
      result.status === "waiting" && strictTime(result.nextAt) ? result.nextAt : now() + intervalMs;
    await db.runTransaction(async tx => {
      const current = await tx.get(control);
      if (current.get("token") === token && current.get("until") > now()) tx.update(control, { token: null, until: 0, nextAt });
    });
    return { ...result, admission, nextAt };
  }
  return { run, importCutover: coordinator.importCutover, setStopped: coordinator.setStopped };
}

module.exports = { profile, eventSlot, prepareGenuineRuntime, createCostControlledRehearsal };
