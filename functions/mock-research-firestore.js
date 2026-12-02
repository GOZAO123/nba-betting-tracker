"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");

const collection = "mockResearchPersistence";
const bigBallsDailyLimit = 900;
const leaseMs = 25_000;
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
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const waitUntil = async operation => {
    const end = Date.now() + 8_000;
    do {
      const result = await operation();
      if (result !== undefined) return result;
      await delay(150);
    } while (Date.now() < end);
    fail("aborted", "Mock research is already in progress. Try again shortly.");
  };

  function forecastRecord(snapshot) {
    if (!snapshot.exists) return undefined;
    if (snapshot.get("datasetKind") !== "synthetic") fail("data-loss", "Invalid stored mock forecast.");
    return JSON.parse(snapshot.get("record"));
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
        return true;
      });
    },
    async acquire(key, fresh, load) {
      const cache = ref("cache", key);
      const token = randomUUID();
      const reservation = await waitUntil(() => db.runTransaction(async tx => {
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
        const reserved = await reserveAcquisition({ db, transaction: tx, kind: "mock", time, serverTimestamp });
        if (!reserved) fail("resource-exhausted", "The mock acquisition UTC-day allowance is full.");
        tx.set(cache, { datasetKind: "synthetic", state: "pending", token, reservedDay: day,
          expiresAt: time + leaseMs, reservedAt: serverTimestamp() }, { merge: true });
        return { day, previous };
      }));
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
      const current = await cache.get();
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
