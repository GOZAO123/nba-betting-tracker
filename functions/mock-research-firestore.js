"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const collection = "mockResearchPersistence";
const bigBallsDailyLimit = 900;
const leaseMs = 25_000;
const reviewLimit = 12;
const utcDay = time => new Date(time).toISOString().slice(0, 10);
const digest = value => createHash("sha256").update(value).digest("hex");

function accountingRef(db, kind, day) {
  if (kind !== "mock" && kind !== "bigballs") throw new Error("Unknown acquisition accounting kind.");
  return db.collection(collection).doc("accounting-" + kind + "-" + day);
}

// The counter is application-wide. A reservation is charged before dispatch
// and is never refunded, including after an ambiguous failure.
async function reserveAcquisition({ db, transaction, kind, time, serverTimestamp }) {
  const day = utcDay(time);
  const ref = accountingRef(db, kind, day);
  const snapshot = await transaction.get(ref);
  const attempts = snapshot.exists ? snapshot.get("attempts") : 0;
  if (!Number.isSafeInteger(attempts) || attempts < 0 || attempts >= bigBallsDailyLimit) return false;
  transaction.set(ref, { kind, day, attempts: attempts + 1, updatedAt: serverTimestamp() });
  return true;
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
    async acquire(key, fresh, load, canStart = () => true) {
      const checkBudget = () => {
        if (!canStart()) fail("deadline-exceeded", "Completed-game evidence budget exhausted.");
      };
      const cache = ref("cache", key);
      const token = randomUUID();
      const reservation = await waitUntil(() => db.runTransaction(async tx => {
        checkBudget();
        const snapshot = await tx.get(cache);
        if (snapshot.exists && snapshot.get("datasetKind") !== "synthetic") fail("data-loss", "Invalid mock cache scope.");
        const payload = snapshot.get("payload");
        const previous = payload === undefined ? undefined : JSON.parse(payload);
        if (previous && fresh(previous)) return { hit: true, value: previous };
        const time = now();
        const day = utcDay(time);
        if (snapshot.get("reservedDay") === day) {
          if (snapshot.get("state") === "failed" ||
              (snapshot.get("state") === "pending" && snapshot.get("expiresAt") <= time)) {
            fail("failed-precondition", "Mock acquisition is held for this UTC day after an uncertain attempt.");
          }
          if (snapshot.get("state") === "pending") return undefined;
        }
        if (snapshot.get("state") === "pending" && snapshot.get("expiresAt") > time) return undefined;
        checkBudget();
        const reserved = await reserveAcquisition({ db, transaction: tx, kind: "mock", time, serverTimestamp });
        if (!reserved) fail("resource-exhausted", "The mock acquisition UTC-day allowance is full.");
        tx.set(cache, { datasetKind: "synthetic", state: "pending", token, reservedDay: day,
          expiresAt: time + leaseMs, reservedAt: serverTimestamp() }, { merge: true });
        return { day, previous };
      }), checkBudget);
      if (reservation.hit) return reservation.value;
      const assertOwnership = (snapshot, time) => {
        if (snapshot.get("token") !== token || snapshot.get("state") !== "pending" ||
            snapshot.get("reservedDay") !== reservation.day || !(snapshot.get("expiresAt") > time)) {
          fail("aborted", "Mock acquisition ownership expired.");
        }
      };
      const finish = (state, value) => db.runTransaction(async tx => {
        assertOwnership(await tx.get(cache), now());
        tx.update(cache, { state, ...(state === "ready" && { payload: JSON.stringify(value) }),
          finishedAt: serverTimestamp() });
      });
      // Re-read after the reservation commits. Dispatch stays outside retriable transactions.
      checkBudget();
      const current = await cache.get();
      checkBudget();
      const dispatchAt = now();
      assertOwnership(current, dispatchAt);
      if (utcDay(dispatchAt) !== reservation.day) fail("aborted", "Mock acquisition reservation crossed UTC midnight.");
      let value;
      try {
        value = await load(reservation.previous);
      } catch (error) {
        await finish("failed");
        throw error;
      }
      await finish("ready", value);
      return value;
    }
  };
}

module.exports = { createMockResearchPersistence, reserveAcquisition };
