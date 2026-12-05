"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const { confirmedRateLimit } = require("./bigballs-transport");
const { isGenuineExecution, genuineAuthorityRef } = require("./bigballs-genuine-authority");

const collection = "mockResearchPersistence";
const bigBallsDailyLimit = 900;
const leaseMs = 25_000;
const reviewLimit = 12;
const utcDay = time => new Date(time).toISOString().slice(0, 10);
const digest = value => createHash("sha256").update(value).digest("hex");

function accountingRef(db, kind, day) {
  if (!["mock", "bigballs", "bigballs-test"].includes(kind)) throw new Error("Unknown acquisition accounting kind.");
  return db.collection(collection).doc("accounting-" + kind + "-" + day);
}

function quotaState(daily, rate, time, admissionLimit = bigBallsDailyLimit) {
  const attempts = daily.exists ? daily.get("attempts") : 0;
  const previous = rate?.exists ? rate.get("reservations") : [];
  const holdUntil = rate?.get("holdUntil") ?? 0;
  const valid = Number.isSafeInteger(admissionLimit) && admissionLimit > 0 && admissionLimit <= bigBallsDailyLimit &&
    Number.isSafeInteger(attempts) && attempts >= 0 &&
    Array.isArray(previous) && previous.every(value => Number.isSafeInteger(value) && value <= time) &&
    Number.isSafeInteger(holdUntil) && holdUntil >= 0;
  const recent = valid ? previous.filter(value => time - value < 65_000) : [];
  return { valid, attempts, recent, holdUntil,
    dailyRemaining: valid ? Math.max(0, admissionLimit - attempts) : 0,
    rollingRemaining: valid ? Math.max(0, 85 - recent.length) : 0 };
}

function authorityRef(db) {
  return db.collection("bigBallsUnattended").doc("authority");
}

async function assertAcquisitionAuthority(db, tx, kind, token, time) {
  if (kind === "mock") return;
  if (kind === "bigballs" && isGenuineExecution(token)) {
    if (token.db !== db) throw Object.assign(new Error("Authority database mismatch."), { code: "permission-denied" });
    return token.check(tx);
  }
  if (db.projectId !== "demo-nba-statistical-research" ||
      !/^127\.0\.0\.1:[0-9]+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")) {
    throw Object.assign(new Error("Genuine acquisition authority is unbound."), { code: "failed-precondition" });
  }
  if (kind !== "bigballs-test") {
    const ref = genuineAuthorityRef(db);
    if ((await (tx ? tx.get(ref) : ref.get())).exists) {
      throw Object.assign(new Error("Bound scope requires genuine authority."), { code: "permission-denied" });
    }
    return; // Pre-cutover genuine-shaped regression fixtures.
  }
  const ref = authorityRef(db);
  const state = await (tx ? tx.get(ref) : ref.get());
  if (!state.exists && token === undefined) return; // Pre-cutover synthetic tests.
  if (!token || state.get("authority") !== "firestore" || state.get("token") !== token ||
      state.get("stopped") !== false || !(state.get("until") > time)) {
    throw Object.assign(new Error("Shared acquisition ownership is unavailable."),
      { code: token ? "aborted" : "permission-denied" });
  }
  return state.get("commissioningDailyLimit");
}

// Reservations are charged once and retained after ambiguous failures.
async function reserveAcquisition({ db, transaction, kind, time, serverTimestamp, rateControlled = false, admit = () => {}, authorityToken }) {
  const admissionLimit = await assertAcquisitionAuthority(db, transaction, kind, authorityToken, time);
  const day = utcDay(time);
  const ref = accountingRef(db, kind, day);
  const daily = await transaction.get(ref);
  const rate = rateControlled ? db.collection(collection).doc(kind + "-dispatch-rate") : null;
  const state = quotaState(daily, rate ? await transaction.get(rate) : null, time, admissionLimit);
  if (!state.dailyRemaining || !state.rollingRemaining || state.holdUntil > time) return false;
  admit();
  if (rate) transaction.set(rate, { reservations: [...state.recent, time], updatedAt: serverTimestamp() }, { merge: true });
  transaction.set(ref, { kind, day, attempts: state.attempts + 1, updatedAt: serverTimestamp() }, { merge: true });
  return true;
}

async function readAcquisitionQuota(db, kind, time, admissionLimit) {
  const [daily, rate, authority] = await db.getAll(accountingRef(db, kind, utcDay(time)),
    db.collection(collection).doc(kind + "-dispatch-rate"), ...(kind === "bigballs-test" ? [authorityRef(db)] : []));
  const { recent, ...quota } = quotaState(daily, rate, time, admissionLimit ?? authority?.get("commissioningDailyLimit"));
  return { ...quota, day: utcDay(time) };
}

async function readAcquisitionAccounting(db, kind, day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day)) ||
      utcDay(Date.parse(day)) !== day) throw new RangeError("Invalid acquisition day.");
  const ref = accountingRef(db, kind, day);
  return db.runTransaction(async tx => {
    const daily = await tx.get(ref);
    const records = await tx.get(ref.collection("attempts").limit(bigBallsDailyLimit + 1));
    const committedReservations = daily.get("attempts") ?? 0;
    const counts = { reserved: 0, dispatch_intent: 0, wire_admitted: 0, succeeded: 0, rate_limited: 0, uncertain: 0 };
    for (const record of records.docs) {
      const state = record.get("state");
      if (!Object.hasOwn(counts, state)) throw new Error("Invalid acquisition attempt state.");
      counts[state]++;
    }
    if (!Number.isSafeInteger(committedReservations) || committedReservations < records.size ||
        committedReservations > bigBallsDailyLimit) throw new Error("Invalid acquisition accounting.");
    return { committedReservations, ...counts, unattributedReservations: committedReservations - records.size };
  }, { readOnly: true });
}

function createMockResearchPersistence({ db, ownerUid, HttpsError, serverTimestamp, now = Date.now }) {
  const scope = digest("synthetic-v1:" + ownerUid);
  const ref = (type, key) => db.collection(collection).doc(type + "-" + scope + "-" + digest(key));
  const review = db.collection(collection).doc("review-" + scope);
  const pendingRef = key => review.collection("pending").doc(digest(key));
  const resultRef = key => review.collection("outcomes").doc(digest(key));
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const waitUntil = async (operation, checkBudget = () => {}) => {
    const end = Date.now() + 8_000;
    do {
      checkBudget();
      const result = await operation();
      if (result !== undefined) return result;
      checkBudget();
      await delay(150);
    } while (Date.now() < end);
    fail("aborted", "Mock research is already in progress. Try again shortly.");
  };

  function forecastRecord(snapshot) {
    if (!snapshot.exists) return undefined;
    if (snapshot.get("datasetKind") !== "synthetic") fail("data-loss", "Invalid stored mock forecast.");
    return JSON.parse(snapshot.get("record"));
  }

  function pendingEntry(record) {
    const { id, fixture } = record?.output ?? {};
    if (typeof id !== "string" || !id || !Number.isSafeInteger(fixture?.startAt)) return null;
    return { key: id, checkAfter: fixture.startAt };
  }

  return {
    async get(key) {
      return forecastRecord(await ref("forecast", key).get());
    },
    async run(key, operation) {
      const lock = ref("analysis", key);
      const forecast = ref("forecast", key);
      const token = randomUUID();
      const claim = await waitUntil(() => db.runTransaction(async tx => {
        const saved = forecastRecord(await tx.get(forecast));
        if (saved) return { output: saved.output };
        const existing = await tx.get(lock);
        const time = now();
        if (existing.exists && existing.get("expiresAt") > time) return undefined;
        tx.set(lock, { token, expiresAt: time + leaseMs, claimedAt: serverTimestamp() });
        return { token };
      }));
      if (claim.output) return claim.output;
      try {
        return await operation(token);
      } finally {
        await db.runTransaction(async tx => {
          const existing = await tx.get(lock);
          if (existing.get("token") === token) tx.delete(lock);
        });
      }
    },
    async create(key, record, token) {
      if (record.datasetKind !== "synthetic" || record.input?.datasetKind !== "synthetic" ||
          record.output?.datasetKind !== "synthetic" || record.output.id !== key ||
          record.output.timing !== "schedule_only") fail("invalid-argument", "Invalid mock forecast scope.");
      const forecast = ref("forecast", key);
      const lock = ref("analysis", key);
      const serialized = JSON.stringify(record);
      return db.runTransaction(async tx => {
        const existing = forecastRecord(await tx.get(forecast));
        if (existing) {
          if (isDeepStrictEqual(existing, JSON.parse(serialized))) return false;
          fail("already-exists", "A different immutable mock forecast already exists.");
        }
        const claim = await tx.get(lock);
        const time = now();
        if (!token || claim.get("token") !== token || claim.get("expiresAt") <= time) {
          fail("aborted", "Mock forecast ownership expired.");
        }
        if (!(time < record.output.freshness?.deadline)) fail("failed-precondition", "Mock forecast preservation window closed.");
        tx.create(forecast, { datasetKind: "synthetic", record: serialized, createdAt: serverTimestamp() });
        const pending = pendingEntry(record);
        if (pending) tx.create(pendingRef(key), pending);
        return true;
      });
    },
    async reviewPending(asOf) {
      // Existing 77.0B forecasts predate the pending index. Backfill at most
      // one owner-scoped page per invocation, then use the due queue alone.
      const migration = await review.get();
      if (migration.get("legacyComplete") !== true) {
        await db.runTransaction(async tx => {
          const state = await tx.get(review);
          if (state.get("legacyComplete") === true) return;
          const prefix = "forecast-" + scope + "-";
          const forecasts = await tx.get(db.collection(collection).orderBy("__name__")
            .startAfter(state.get("legacyCursor") ?? prefix).endBefore(prefix + "~").limit(reviewLimit));
          const entries = forecasts.docs.map(doc => pendingEntry(forecastRecord(doc))).filter(Boolean);
          const markers = entries.length ? await tx.getAll(...entries.flatMap(({key}) => [pendingRef(key), resultRef(key)])) : [];
          for (const [i, entry] of entries.entries()) {
            if (!markers[2 * i].exists && !markers[2 * i + 1].exists) tx.create(pendingRef(entry.key), entry);
          }
          tx.set(review, { legacyComplete: forecasts.size < reviewLimit,
            legacyCursor: forecasts.docs.at(-1)?.id ?? state.get("legacyCursor") ?? prefix });
        });
      }
      const queue = await review.collection("pending").where("checkAfter", "<=", asOf).orderBy("checkAfter")
        .limit(reviewLimit).get();
      const documents = queue.docs;
      const forecasts = documents.length ? await db.getAll(...documents.map(doc => ref("forecast", doc.get("key")))) : [];
      const records = forecasts.map((doc, index) => {
        const record = forecastRecord(doc);
        const key = documents[index].get("key");
        if (!record || record.output?.id !== key) fail("data-loss", "Invalid pending forecast.");
        return { key, record, fingerprint: digest(doc.get("record")) };
      });
      return records;
    },
    async reviewQueueState(asOf) {
      // Query after processing so a deferred item is waiting, rather than due.
      const pending = review.collection("pending");
      const [due, waiting, migration] = await Promise.all([
        pending.where("checkAfter", "<=", asOf).limit(1).get(),
        pending.where("checkAfter", ">", asOf).limit(1).get(),
        review.get()
      ]);
      return { dueRemaining: !due.empty, waiting: !waiting.empty, discoveryPending: migration.get("legacyComplete") !== true };
    },
    async recentOutcomes() {
      const results = await review.collection("outcomes").orderBy("createdAt", "desc").limit(reviewLimit).get();
      return results.docs.map(doc => {
        const result = JSON.parse(doc.get("result"));
        if (doc.get("datasetKind") !== "synthetic" || result?.datasetKind !== "synthetic" ||
            result.timing !== "schedule_only" || result.forecastSha256 !== doc.get("forecastSha256")) {
          fail("data-loss", "Invalid stored mock outcome.");
        }
        return result;
      });
    },
    async deferReview(key, checkAfter) {
      const pending = pendingRef(key);
      await db.runTransaction(async tx => {
        const current = await tx.get(pending);
        if (current.exists && current.get("checkAfter") < checkAfter) tx.update(pending, { checkAfter });
      });
    },
    async completeReview(key, fingerprint, result) {
      const outcome = resultRef(key);
      return db.runTransaction(async tx => {
        const forecast = await tx.get(ref("forecast", key));
        const old = await tx.get(outcome);
        const record = forecastRecord(forecast);
        if (record?.output?.id !== key || record.output.timing !== "schedule_only" ||
            digest(forecast.get("record")) !== fingerprint || result.forecastId !== key ||
            result.forecastSha256 !== fingerprint || result.datasetKind !== "synthetic" ||
            result.timing !== "schedule_only" || !["played", "dnp", "cancelled"].includes(result.status)) {
          fail("failed-precondition", "Result does not match the preserved synthetic forecast.");
        }
        if (old.exists) {
          const existing = JSON.parse(old.get("result"));
          if (existing.forecastSha256 !== fingerprint || existing.status !== result.status ||
              !isDeepStrictEqual(existing.markets, result.markets)) {
            fail("already-exists", "A different immutable mock result already exists.");
          }
          return { created: false, result: existing };
        }
        tx.create(outcome, { datasetKind: "synthetic", forecastSha256: fingerprint,
          result: JSON.stringify(result), createdAt: serverTimestamp() });
        tx.delete(pendingRef(key));
        return { created: true, result };
      });
    },
    acquire: createResearchAcquirer({ db, HttpsError, serverTimestamp, now, cacheRef: key => ref("cache", key) })
  };
}

function createResearchAcquirer({ db, HttpsError, serverTimestamp, now = Date.now, cacheRef,
  kind = "mock", datasetKind = kind === "bigballs" ? "genuine" : "synthetic", observe = async () => {}, authorize, authorityToken }) {
  const genuine = kind === "bigballs" || kind === "bigballs-test";
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const waitUntil = async (operation, checkBudget) => {
    const end = Date.now() + 8_000;
    do {
      checkBudget();
      const result = await operation();
      if (result !== undefined) return result;
      checkBudget();
      await delay(150);
    } while (Date.now() < end);
    fail("aborted", "Research acquisition is already in progress.");
  };
  return async function acquire(key, fresh, load, canStart = () => true, observeAttempt = () => {}) {
    const checkBudget = () => {
      if (!canStart()) fail("deadline-exceeded", "Completed-game evidence budget exhausted.");
    };
    const cache = cacheRef(key);
    const token = randomUUID();
    const reservation = await waitUntil(() => db.runTransaction(async tx => {
      checkBudget();
      const snapshot = await tx.get(cache);
      if (snapshot.exists && snapshot.get("datasetKind") !== datasetKind) fail("data-loss", "Invalid mock cache scope.");
      const payload = snapshot.get("payload");
      const previous = payload === undefined ? undefined : JSON.parse(payload);
      const cacheHit = previous && fresh(previous);
      if (genuine) await assertAcquisitionAuthority(db, tx, kind, authorityToken, now());
      if (authorize) await authorize(tx, cacheHit ? undefined : key);
      if (cacheHit) return { hit: true, value: previous };
      const time = now();
      const day = utcDay(time);
      const state = snapshot.get("state");
      const confirmed = snapshot.get("rateLimitSource") === "verified_transport_429";
      if (genuine && ((state === "failed" && !confirmed) ||
          (state === "pending" && snapshot.get("expiresAt") <= time))) {
        throw Object.assign(new HttpsError("failed-precondition", "Research acquisition requires uncertainty review."),
          { disposition: "held_uncertain" });
      }
      if (snapshot.get("reservedDay") === day) {
        if ((snapshot.get("state") === "failed" && !confirmed) ||
            (snapshot.get("state") === "pending" && snapshot.get("expiresAt") <= time)) {
          fail("failed-precondition", "Mock acquisition is held for this UTC day after an uncertain attempt.");
        }
        if (snapshot.get("state") === "pending") return undefined;
      }
      if (snapshot.get("state") === "pending" && snapshot.get("expiresAt") > time) return undefined;
      checkBudget();
      const reserved = await reserveAcquisition({ db, transaction: tx, kind, time, serverTimestamp, rateControlled: genuine, admit: genuine ? checkBudget : undefined, authorityToken });
      if (!reserved) fail("resource-exhausted", "The mock acquisition UTC-day allowance is full.");
      tx.set(cache, { datasetKind, state: "pending", token, reservedDay: day,
        expiresAt: time + (genuine ? 5_000 : leaseMs), reservedAt: serverTimestamp() }, { merge: true });
      if (genuine) tx.create(accountingRef(db, kind, day).collection("attempts").doc(token), {
        requestKey: digest(key), state: "reserved", createdAt: serverTimestamp(),
        ...(isGenuineExecution(authorityToken) ? { proofDigest: authorityToken.proofDigest, operation: authorityToken.operation, coordinator: authorityToken.coordinator } : {})
      });
      return { day, previous, token };
    }), checkBudget);
    if (reservation.hit) return reservation.value;
    const attempt = genuine ? accountingRef(db, kind, reservation.day).collection("attempts").doc(token) : null;
    if (attempt) {
      observeAttempt(attempt.path);
      await observe("after_reservation", key);
    }
    const assertOwnership = (snapshot, time) => {
      if (snapshot.get("token") !== token || snapshot.get("state") !== "pending" ||
          snapshot.get("reservedDay") !== reservation.day || (time !== null && !(snapshot.get("expiresAt") > time))) {
        fail("aborted", "Mock acquisition ownership expired.");
      }
    };
    const finish = (state, value, holdMs) => db.runTransaction(async tx => {
      const current = await tx.get(cache);
      const rate = genuine && holdMs ? db.collection(collection).doc(kind + "-dispatch-rate") : null;
      const policy = rate ? await tx.get(rate) : null;
      if (isGenuineExecution(authorityToken)) await authorityToken.check(tx);
      if (rate) tx.set(rate, { holdUntil: Math.max(policy.get("holdUntil") ?? 0, now() + holdMs) }, { merge: true });
      assertOwnership(current, genuine ? null : now());
      tx.update(cache, { state, rateLimitSource: rate ? "verified_transport_429" : null, ...(state === "ready" && { payload: JSON.stringify(value) }),
        finishedAt: serverTimestamp() });
      if (attempt) tx.update(attempt, { state: state === "ready" ? "succeeded" : rate ? "rate_limited" : "uncertain",
        completedAt: serverTimestamp() });
    });
    // Re-read after the reservation commits. Dispatch stays outside retriable transactions.
    checkBudget();
    const current = await cache.get();
    checkBudget();
    const dispatchAt = now();
    assertOwnership(current, dispatchAt);
    if (utcDay(dispatchAt) !== reservation.day) fail("aborted", "Mock acquisition reservation crossed UTC midnight.");
    if (attempt) {
      await db.runTransaction(async tx => {
        const current = await tx.get(cache);
        await assertAcquisitionAuthority(db, tx, kind, authorityToken, now());
        if (authorize) await authorize(tx, key);
        checkBudget();
        assertOwnership(current, now());
        if (utcDay(now()) !== reservation.day) fail("aborted", "Acquisition crossed UTC midnight.");
        tx.update(attempt, { state: "dispatch_intent", dispatchIntentAt: serverTimestamp() });
      });
      checkBudget();
      assertOwnership(current, now());
      if (utcDay(now()) !== reservation.day) fail("aborted", "Acquisition crossed UTC midnight.");
    }
    if (genuine) await assertAcquisitionAuthority(db, null, kind, authorityToken, now());
    if (authorize) {
      await authorize(null, key);
      checkBudget();
      assertOwnership(current, now());
      if (utcDay(now()) !== reservation.day) fail("aborted", "Acquisition crossed UTC midnight.");
    }
    let value;
    try {
      value = await load(reservation.previous, reservation.token);
    } catch (error) {
      await finish("failed", undefined, confirmedRateLimit(error));
      throw error;
    }
    await finish("ready", value);
    if (attempt) await observe("after_evidence", key);
    return value;
  };
}

module.exports = { createMockResearchPersistence, reserveAcquisition, createResearchAcquirer, readAcquisitionQuota, readAcquisitionAccounting, accountingRef, authorityRef, assertAcquisitionAuthority };
