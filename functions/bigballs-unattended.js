"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { createBigBallsActions } = require("./bigballs-research");
const { createBigBallsStore } = require("./bigballs-research-store");
const { accountingRef, readAcquisitionQuota, authorityRef } = require("./mock-research-firestore");

const minute = 60_000;
const dayMs = 86_400_000;
const maxAttempts = 900;
const rateWindow = 65_000;
const dayOf = time => new Date(time).toISOString().slice(0, 10);
const hash = text => createHash("sha256").update(text).digest("hex");
const sourceNames = ["backend", "commissioning", "diagnostics"];
const safeTime = value => Number.isSafeInteger(value) && value >= 0;

function readCutover(evidence, time, datasetKind = "synthetic") {
  if (evidence?.datasetKind !== datasetKind || !safeTime(evidence.through) || evidence.through > time ||
      time - evidence.through >= rateWindow || dayOf(evidence.through) !== dayOf(time) ||
      !Array.isArray(evidence.sources) || evidence.sources.length !== sourceNames.length) {
    throw new Error("Incomplete or stale cutover evidence.");
  }
  const sources = [...evidence.sources].sort((a, b) => String(a?.source).localeCompare(String(b?.source)));
  const ids = new Set();
  const recent = [];
  const holds = new Set();
  let holdUntil = 0;
  let externalAttempts = 0;
  let backendAttempts = 0;
  let backendRecent = [];
  for (const [i, source] of sources.entries()) {
    if (source?.source !== sourceNames[i] || source.suspended !== true || source.drained !== true || source.complete !== true ||
        !safeTime(source.holdUntil) || !Array.isArray(source.attempts) || source.attempts.length > maxAttempts + 85 ||
        !Array.isArray(source.holds) || source.holds.length > maxAttempts) throw new Error("Unverified source inventory.");
    let today = 0;
    const sourceRecent = [];
    for (const attempt of source.attempts) {
      if (!/^[0-9a-f]{64}$/.test(attempt?.id) || ids.has(attempt.id) || !safeTime(attempt.at) ||
          attempt.at > evidence.through || (dayOf(attempt.at) !== dayOf(time) && time - attempt.at >= rateWindow)) {
        throw new Error("Conflicting or out-of-scope reservation.");
      }
      ids.add(attempt.id);
      if (dayOf(attempt.at) === dayOf(time)) today++;
      if (time - attempt.at < rateWindow) sourceRecent.push(attempt.at);
    }
    for (const identity of source.holds) {
      if (!/^[0-9a-f]{64}$/.test(identity)) throw new Error("Invalid uncertainty identity.");
      holds.add(identity);
    }
    holdUntil = Math.max(holdUntil, source.holdUntil);
    if (source.source === "backend") {
      backendAttempts = today;
      backendRecent = sourceRecent.sort((a, b) => a - b);
    } else {
      externalAttempts += today;
      recent.push(...sourceRecent);
    }
  }
  if (backendAttempts + externalAttempts > maxAttempts) throw new Error("Carry-in exceeds the daily ceiling.");
  return { backendAttempts, externalAttempts, backendRecent, recent, holdUntil, holds: [...holds].sort() };
}

function createUnattendedResearch({ db, ownerUid, HttpsError, serverTimestamp, loadNative, offlineTransport,
  capability, verifyCutover, enabled = () => false, now = Date.now, elapsed = () => performance.now(), observe, commissioningDailyLimit }) {
  if (!ownerUid || !capability || typeof capability !== "object" || db.projectId !== "demo-nba-statistical-research" ||
      !/^127\.0\.0\.1:[0-9]+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
    throw new Error("Unattended rehearsal requires isolated synthetic Firestore.");
  }
  if (commissioningDailyLimit !== undefined && (!Number.isSafeInteger(commissioningDailyLimit) ||
      commissioningDailyLimit < 1 || commissioningDailyLimit > 24)) throw new Error("Invalid commissioning reservation ceiling.");
  const kind = "bigballs-test";
  const control = authorityRef(db);
  const rate = db.collection("mockResearchPersistence").doc(kind + "-dispatch-rate");
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const requireTrust = presented => {
    if (presented !== capability) fail("permission-denied", "Trusted runtime capability required.");
  };

  async function importCutover(presented, proposedAuthority, snapshot) {
    requireTrust(presented);
    if (!/^[a-z0-9-]{1,48}$/.test(proposedAuthority)) throw new Error("Invalid authority.");
    const evidence = structuredClone(snapshot);
    const fingerprint = hash(JSON.stringify(evidence));
    if (await verifyCutover?.(fingerprint, proposedAuthority) !== true) throw new Error("Cutover evidence was not independently verified.");
    return db.runTransaction(async tx => {
      const current = await tx.get(control);
      if (current.exists) {
        if (current.get("authority") !== proposedAuthority || current.get("fingerprint") !== fingerprint ||
            current.get("commissioningDailyLimit") !== commissioningDailyLimit) {
          throw new Error("A different cutover authority is already admitted.");
        }
        return false;
      }
      const time = now();
      const cutover = readCutover(evidence, time);
      const daily = accountingRef(db, kind, dayOf(time));
      const [dailyState, rateState] = await Promise.all([tx.get(daily), tx.get(rate)]);
      const messages = rateState.get("reservations") ?? [];
      const cooldown = rateState.get("holdUntil") ?? 0;
      if (!Array.isArray(messages) || messages.some(at => !safeTime(at) || at > time) || !safeTime(cooldown) ||
          (dailyState.get("attempts") ?? 0) !== cutover.backendAttempts ||
          JSON.stringify(messages.filter(at => time - at < rateWindow).sort((a, b) => a - b)) !== JSON.stringify(cutover.backendRecent)) {
        throw new Error("Cutover does not match the durable counter or rolling history.");
      }
      tx.set(daily, { kind, day: dayOf(time), attempts: cutover.backendAttempts + cutover.externalAttempts,
        carryIn: cutover.externalAttempts, updatedAt: serverTimestamp() }, { merge: true });
      tx.set(rate, { reservations: [...cutover.backendRecent, ...cutover.recent].sort((a, b) => a - b),
        holdUntil: Math.max(cooldown, cutover.holdUntil) }, { merge: true });
      tx.create(control, { authority: proposedAuthority, fingerprint, holds: cutover.holds, stopped: true,
        ...(commissioningDailyLimit === undefined ? {} : { commissioningDailyLimit }),
        until: 0, notBefore: 0, nextDiscoveryAt: 0, completedEventAt: -1 });
      return true;
    });
  }

  async function setStopped(presented, stopped) {
    requireTrust(presented);
    if (typeof stopped !== "boolean") throw new Error("Invalid stop state.");
    await db.runTransaction(async tx => {
      const current = await tx.get(control);
      if (!current.exists) fail("failed-precondition", "Shared quota is unverified.");
      // Resumption cannot revive an earlier invocation's token.
      tx.update(control, { stopped, token: null, notBefore: 0 });
    });
  }

  async function run(presented, event) {
    requireTrust(presented);
    if (!enabled() || typeof offlineTransport !== "function") return { status: "disabled" };
    const time = now();
    if (!safeTime(event?.scheduledAt) || event.scheduledAt > time) fail("invalid-argument", "Invalid execution time.");
    // Read durable work independently of the worker's scan-local more flag.
    const options = { db, ownerUid, HttpsError, now, serverTimestamp, mode: "prospective-test" };
    const statusStore = createBigBallsStore(options);
    const work = await statusStore.continuation();
    const token = randomUUID();
    const claim = await db.runTransaction(async tx => {
      const current = await tx.get(control);
      if (!current.exists || current.get("authority") !== "firestore") return { status: "quota_unready" };
      if (current.get("stopped")) return { status: "stopped" };
      if (current.get("until") > now()) return { status: "busy", nextAt: current.get("until") };
      if (event.scheduledAt <= current.get("completedEventAt")) return { status: "duplicate" };
      const nextAt = Math.max(current.get("notBefore"), Math.min(current.get("nextDiscoveryAt"), work.nextAt ?? Infinity));
      if (nextAt > now()) return { status: "waiting", nextAt };
      tx.update(control, { token, until: now() + 40_000 });
      return { status: "running" };
    });
    if (claim.status !== "running") return claim;

    await observe?.("after_coordinator_admission");
    const initialQuota = await readAcquisitionQuota(db, kind, now());
    const cacheOnly = !initialQuota.valid || initialQuota.dailyRemaining === 0 || initialQuota.rollingRemaining === 0 ||
      initialQuota.holdUntil > now();
    const started = elapsed();
    const startedCpu = process.cpuUsage();
    const withinTime = () => enabled() && elapsed() - started < 20_000;
    const authorize = async (tx, path) => {
      const current = await (tx ? tx.get(control) : control.get());
      if (!withinTime() || current.get("token") !== token || current.get("stopped") || current.get("until") <= now() ||
          current.get("authority") !== "firestore") fail("aborted", "Trusted runtime ownership is unavailable.");
      if (path && current.get("holds").includes(hash(path))) {
        throw Object.assign(new HttpsError("failed-precondition", "Cutover uncertainty requires review."), { disposition: "held_uncertain" });
      }
      if (path && cacheOnly) fail("resource-exhausted", "This invocation is cache-only.");
    };
    const store = createBigBallsStore({ ...options, authorize, observe, authorityToken: token });
    const worker = createBigBallsActions({ ...options, store, loadNative, transport: offlineTransport,
      enabled: withinTime, budgetNow: elapsed });
    let outcome;
    let nextAt;
    let quota;
    let remaining;
    try {
      outcome = await worker.runOfflineBatch({ enabled: withinTime, emergencyStop: () => !withinTime() });
      [quota, remaining] = await Promise.all([readAcquisitionQuota(db, kind, now()), store.continuation()]);
      const discoveryAt = now() + (outcome.more ? 2 : outcome.deferred || outcome.playersExamined || outcome.forecasts.length ? 15 : 60) * minute;
      const restriction = Math.max(quota.holdUntil, quota.dailyRemaining === 0 ? Date.parse(quota.day) + dayMs : 0,
        quota.rollingRemaining === 0 ? now() + rateWindow : 0);
      const notBefore = now() + 2 * minute;
      nextAt = Math.max(notBefore, Math.min(discoveryAt, remaining.nextAt ?? Infinity));
      await db.runTransaction(async tx => {
        const current = await tx.get(control);
        if (current.get("token") === token && current.get("until") > now()) {
          tx.update(control, { token: null, until: 0, notBefore, nextDiscoveryAt: discoveryAt,
            completedEventAt: event.scheduledAt });
        }
      });
      const cpu = process.cpuUsage(startedCpu);
      return { status: "ran", outcome, nextAt, quota, cacheOnly, acquisitionNextAt: restriction,
        unresolved: remaining.actionable, continuationTruncated: remaining.truncated,
        telemetry: { elapsedMs: Math.ceil(elapsed() - started), rssBytes: process.memoryUsage().rss,
          cpuMicroseconds: cpu.user + cpu.system, invocations: 1 } };
    } catch (error) {
      // The persisted lease expires after interruption. Never release a replacement worker's lease.
      if (error?.code === "aborted") return { status: "interrupted" };
      throw error;
    }
  }
  return { importCutover, setStopped, run };
}

module.exports = { createUnattendedResearch, readCutover };
