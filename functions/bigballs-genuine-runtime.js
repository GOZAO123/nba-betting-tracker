"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { createBigBallsActions } = require("./bigballs-research");
const { createBigBallsStore } = require("./bigballs-research-store");
const { createBigBallsTransport, requestPath, confirmedRateLimit } = require("./bigballs-transport");
const { accountingRef } = require("./mock-research-firestore");
const { readCutover } = require("./bigballs-unattended");
const { profile, eventSlot } = require("./bigballs-trusted-runtime");
const { readActivation, activationDigest, genuineAuthorityRef, authorityMatches, createExecutionContext,
  isGenuineExecution, profileAllowed } = require("./bigballs-genuine-authority");

const hash = value => createHash("sha256").update(value).digest("hex");
const utcDay = time => new Date(time).toISOString().slice(0, 10);
const pacific = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles",
  year: "numeric", month: "2-digit", day: "2-digit" });
const rehearsalDatabase = "genuine-composition-rehearsal";
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const rateWindow = 65_000;
const rehearseOnly = db => db.projectId === "demo-nba-statistical-research" &&
  db.databaseId === rehearsalDatabase && /^127\.0\.0\.1:[0-9]+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "");

function googleIdTokenVerifier(oauthClient) {
  if (typeof oauthClient?.verifyIdToken !== "function") throw new Error("Google ID token verifier required.");
  return async (token, audience) => (await oauthClient.verifyIdToken({ idToken: token, audience })).getPayload();
}

async function verifySchedulerIdentity(token, verifyIdToken, scope, now) {
  if (typeof token !== "string" || token.length > 12_000 || !token || typeof verifyIdToken !== "function") return false;
  try {
    const claims = await verifyIdToken(token, scope.audience);
    const seconds = Math.floor(now / 1000);
    return ["https://accounts.google.com", "accounts.google.com"].includes(claims?.iss) &&
      claims.aud === scope.audience && claims.sub === scope.schedulerSubject &&
      claims.email === scope.schedulerEmail && claims.email_verified === true &&
      Number.isSafeInteger(claims.iat) && Number.isSafeInteger(claims.exp) &&
      claims.iat <= seconds && claims.exp > seconds && claims.exp - claims.iat <= 3600 && now >= 0;
  } catch {
    return false;
  }
}

// Private candidate transport. The fixed requester is bound only to an injected
// loopback rehearsal adapter. Admission records the one possible wire use.
function createGuardedRehearsalTransport({ db, context, now, serverTimestamp, syntheticFetch }) {
  if (!rehearseOnly(db) || !isGenuineExecution(context) || context.db !== db ||
      !context.rehearsal || typeof syntheticFetch !== "function") throw new Error("Genuine networking is unbound.");
  const fixed = createBigBallsTransport({ offlineFetch: syntheticFetch, offlineCredential: "synthetic-placeholder",
    datasetKind: "synthetic", now: () => now() - 500 });
  return async (operation, reservation) => {
    const path = requestPath(operation);
    if (!profileAllowed(context, operation.type) || !/^[0-9a-f-]{36}$/.test(reservation ?? "")) {
      throw Object.assign(new Error("Transport admission is unavailable."), { code: "permission-denied" });
    }
    const day = utcDay(now());
    const ref = accountingRef(db, "bigballs", day).collection("attempts").doc(reservation);
    const expiresAt = await db.runTransaction(async tx => {
      const row = await tx.get(ref);
      const pending = await tx.get(db.collection("bigBallsResearchEvidence").doc(hash(path)));
      await context.check(tx, path);
      if (utcDay(now()) !== day || row.get("state") !== "dispatch_intent" ||
          row.get("requestKey") !== hash(path) || row.get("proofDigest") !== context.proofDigest ||
          row.get("operation") !== context.operation || row.get("coordinator") !== context.coordinator ||
          pending.get("state") !== "pending" || pending.get("token") !== reservation || pending.get("reservedDay") !== day ||
          !(pending.get("expiresAt") > now())) {
        throw Object.assign(new Error("Durable transport intent required."), { code: "permission-denied" });
      }
      tx.update(ref, { state: "wire_admitted", wireAdmissionAt: serverTimestamp() });
      return pending.get("expiresAt");
    });
    try {
      await context.check(null, path);
      if (utcDay(now()) !== day || now() >= expiresAt) throw Object.assign(new Error("Transport reservation expired."), { code: "aborted" });
      return await fixed(operation, reservation);
    } catch (error) {
      // A transport-confirmed 429 must remain a provider-wide hold even if a
      // stop or an expiry prevents the parent from persisting the evidence.
      const hold = confirmedRateLimit(error);
      if (hold) {
        const rate = db.doc("mockResearchPersistence/bigballs-dispatch-rate");
        await db.runTransaction(async tx => {
          const state = await tx.get(rate);
          tx.set(rate, { holdUntil: Math.max(state.get("holdUntil") ?? 0, now() + hold) }, { merge: true });
        });
      }
      throw error;
    }
  };
}

function createGenuineResearchRuntime({ db, scope: configuredScope, verifierKey, keyId, verifyIdToken, verifyRuntimeIdentity, ownerUid,
  HttpsError, serverTimestamp, loadNative, rehearsalCapability, syntheticFetch, observe,
  enabled = () => false, now = Date.now, elapsed = () => performance.now() }) {
  const scope = Object.freeze({ ...configuredScope });
  const rehearsal = rehearseOnly(db);
  if (!ownerUid || scope.projectId !== db.projectId || (!rehearsal &&
      (db.projectId !== "nba-betting-tracker-3979d" || process.env.FIRESTORE_EMULATOR_HOST || syntheticFetch))) {
    throw new Error("Invalid genuine runtime scope.");
  }
  const ref = genuineAuthorityRef(db);
  const proofFor = envelope => readActivation(envelope, { publicKey: verifierKey, keyId, scope }, now());
  function requireRehearsal(presented) {
    if (!rehearsal || !rehearsalCapability || presented !== rehearsalCapability) {
      throw new HttpsError("permission-denied", "Rehearsal administration is unavailable.");
    }
  }

  async function stageRehearsal(presented, envelope, evidence) {
    requireRehearsal(presented);
    const proof = proofFor(envelope);
    const snapshot = structuredClone(evidence);
    if (!proof || proof.cutoverSha256 !== hash(JSON.stringify(snapshot))) {
      throw new HttpsError("failed-precondition", "Cutover proof is unavailable.");
    }
    return db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (current.exists) throw new HttpsError("already-exists", "Shared authority is already established.");
      const time = now();
      const cutover = readCutover(snapshot, time);
      const daily = accountingRef(db, "bigballs", utcDay(time));
      const rate = db.doc("mockResearchPersistence/bigballs-dispatch-rate");
      const [dayState, rateState] = await Promise.all([tx.get(daily), tx.get(rate)]);
      const rolling = rateState.get("reservations") ?? [];
      const holdUntil = rateState.get("holdUntil") ?? 0;
      if (!Array.isArray(rolling) || rolling.some(at => !isTime(at) || at > time) || !isTime(holdUntil) ||
          (dayState.get("attempts") ?? 0) !== cutover.backendAttempts ||
          JSON.stringify(rolling.filter(at => time - at < rateWindow).sort((a,b)=>a-b)) !== JSON.stringify(cutover.backendRecent)) {
        throw new HttpsError("failed-precondition", "Durable quota history conflicts with cutover.");
      }
      tx.set(daily, { kind:"bigballs", day:utcDay(time), attempts:cutover.backendAttempts + cutover.externalAttempts,
        carryIn:cutover.externalAttempts, updatedAt:serverTimestamp() }, { merge:true });
      tx.set(rate, { reservations:[...cutover.backendRecent,...cutover.recent].sort((a,b)=>a-b),
        holdUntil:Math.max(cutover.holdUntil, holdUntil) }, { merge:true });
      tx.create(ref, { proofDigest:activationDigest(proof), authorityId:proof.authorityId,
        providerScope:proof.providerScope, cutoverSha256:proof.cutoverSha256, holds:cutover.holds,
        stopped:false, retired:false, job:proof.job, expiresAt:proof.expiresAt, maxAdmissions:proof.maxAdmissions,
        totalAdmissions:0, operationalEnd:0, coordinatorEnd:0, lastSlot:-1, nextAt:0 });
    });
  }

  async function setRehearsalStop(presented, retire = false) {
    requireRehearsal(presented);
    await db.runTransaction(async tx => {
      const state = await tx.get(ref);
      if (!state.exists) throw new HttpsError("failed-precondition", "Shared authority is absent.");
      tx.update(ref, { stopped:true, retired:state.get("retired") || retire === true });
    });
  }

  async function run({ oidc, scheduledAt, job, envelope } = {}) {
    const began = elapsed();
    if (!await verifySchedulerIdentity(oidc, verifyIdToken, scope, now())) {
      throw new HttpsError("permission-denied", "Trusted scheduler identity required.");
    }
    if (!enabled()) return { status:"disabled" };
    const identity = await verifyRuntimeIdentity?.();
    if (identity?.projectId !== scope.projectId || identity.principal !== scope.runtimePrincipal || identity.release !== scope.release) {
      throw new HttpsError("permission-denied", "Trusted runtime identity required.");
    }
    const time = now();
    const slot = eventSlot({ scheduledAt }, time);
    if (slot === null || job !== scope.job) return { status:"invalid_invocation" };
    const proof = proofFor(envelope);
    if (!proof) return { status:"activation_unavailable", shutdownRequired:true };
    if (slot < proof.notBefore || slot >= proof.expiresAt) return { status:"invalid_invocation" };
    // Genuine credential and network bindings are intentionally absent in this
    // candidate. The same worker and guard path below can run only in rehearsal.
    if (!rehearsal || typeof syntheticFetch !== "function") return { status:"transport_unbound" };
    const operation = randomUUID();
    const coordinator = randomUUID();
    const day = db.doc("bigBallsGenuineRuntimeDays/" + pacific.format(time));
    const elapsedAllowed = () => enabled() && elapsed() - began < profile.budgetMs;
    const claim = await db.runTransaction(async tx => {
      const current = await tx.get(ref);
      if (!authorityMatches(current, proof)) return { status:"authority_unavailable", shutdownRequired:true };
      if (current.get("operationalEnd") > now() || current.get("coordinatorEnd") > now()) return { status:"busy" };
      if (slot <= current.get("lastSlot")) return { status:"duplicate" };
      const count = current.get("totalAdmissions");
      if (!isTime(count) || count >= proof.maxAdmissions) return { status:"finite_budget", shutdownRequired:true };
      if (current.get("nextAt") > now()) return { status:"waiting", nextAt:current.get("nextAt") };
      const row = await tx.get(day);
      const batches = row.get("batches") ?? 0;
      if (!isTime(batches) || batches >= proof.limits.pacificBatches) return { status:"daily_budget" };
      const readCredits = profile.scheduledReadProvision + (batches + 1) * profile.readsPerBatch;
      const writeCredits = profile.scheduledWriteProvision + (batches + 1) * profile.writesPerBatch;
      const payloadCredits = (count + 1) * profile.batchPayloadBytes;
      if (!elapsedAllowed() || now() >= proof.expiresAt || readCredits > proof.limits.dailyReadCredits ||
          writeCredits > proof.limits.dailyWriteCredits || payloadCredits > proof.limits.payloadBytes) {
        return { status:"operational_budget" };
      }
      const operationalEnd = Math.min(now() + profile.budgetMs, proof.expiresAt);
      const coordinatorEnd = Math.min(now() + 35_000, proof.expiresAt);
      tx.set(day, { batches:batches + 1, readCredits, writeCredits });
      tx.update(ref, { operation, coordinator, operationalEnd, coordinatorEnd, lastSlot:slot,
        totalAdmissions:count + 1, payloadCredits });
      return { status:"admitted", finalAdmission:count + 1 === proof.maxAdmissions };
    });
    if (claim.status !== "admitted") return claim;
    await observe?.("after_joint_admission");

    const context = createExecutionContext({ db, proof, operation, coordinator, now, elapsedAllowed, rehearsal });
    const options = { db, ownerUid, HttpsError, now, serverTimestamp, mode:"prospective", authorityToken:context };
    const store = createBigBallsStore({ ...options, observe });
    const transport = createGuardedRehearsalTransport({ db, context, now, serverTimestamp, syntheticFetch });
    const worker = createBigBallsActions({ ...options, store, loadNative, transport, enabled:elapsedAllowed, budgetNow:elapsed });
    try {
      const outcome = await worker.runOfflineBatch({ enabled:elapsedAllowed, emergencyStop:() => !elapsedAllowed() });
      const remaining = await store.continuation();
      const time = now();
      const discoveryAt = time + (outcome.more ? 15 : outcome.deferred || outcome.playersExamined ? 30 : 60) * 60_000;
      const nextAt = Math.max(time + 15 * 60_000, Math.min(discoveryAt, remaining.nextAt ?? Infinity));
      await db.runTransaction(async tx => {
        await context.check(tx, undefined, false);
        tx.update(ref, { operation:null, coordinator:null, operationalEnd:0, coordinatorEnd:0, nextAt });
      });
      return { status:"ran", outcome, nextAt, shutdownRequired:claim.finalAdmission };
    } catch (error) {
      if (error?.code === "aborted") return { status:"interrupted", shutdownRequired:claim.finalAdmission };
      throw error;
    }
  }
  async function inspectRehearsalShutdown(presented) {
    requireRehearsal(presented);
    const state = await ref.get();
    if (!state.exists || state.get("job") !== scope.job) return { action:"review" };
    const stop = state.get("stopped") === true || state.get("retired") === true ||
      state.get("expiresAt") <= now() || state.get("totalAdmissions") >= state.get("maxAdmissions");
    return { action:stop ? "pause" : "none", job:scope.job };
  }
  return { run, stageRehearsal, setRehearsalStop, inspectRehearsalShutdown };
}

module.exports = { createGenuineResearchRuntime, createGuardedRehearsalTransport, googleIdTokenVerifier };
