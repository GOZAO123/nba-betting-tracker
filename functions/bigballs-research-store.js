"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { createResearchAcquirer, readAcquisitionQuota, readAcquisitionAccounting, assertAcquisitionAuthority } = require("./mock-research-firestore");
const { isGenuineExecution, profileAllowed } = require("./bigballs-genuine-authority");
const { requestPath } = require("./bigballs-transport");
const hash = text => createHash("sha256").update(text).digest("hex");
const batch = 6;
const contract = "bigballs:nba:native-statistical-forecast:v1";
const immutableResultStatuses = new Set(["played", "explicit_dnp", "cancelled"]);

function createBigBallsStore({ db, ownerUid, HttpsError, serverTimestamp, now = Date.now, mode, observe, authorize, authorityToken }) {
  const test = mode === "prospective-test";
  const trusted = isGenuineExecution(authorityToken);
  if (trusted && (authorityToken.db !== db || mode !== "prospective")) throw new Error("Genuine store scope mismatch.");
  if (!["retained-replay", "prospective", "prospective-test"].includes(mode) || !ownerUid ||
      (test && (db.projectId !== "demo-nba-statistical-research" ||
        !/^127\.0\.0\.1:[0-9]+$/.test(process.env.FIRESTORE_EMULATOR_HOST || "")))) {
    throw new Error("Missing Big Balls storage scope.");
  }
  const datasetKind = test || (trusted && authorityToken.rehearsal) ? "synthetic" : "genuine";
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const root = db.collection("bigBallsResearchPersistence").doc(hash(mode + ":" + ownerUid));
  const evidence = test ? root.collection("testEvidence") : db.collection("bigBallsResearchEvidence");
  const kind = test ? "bigballs-test" : "bigballs";
  const cacheRef = path => evidence.doc(hash(path));
  const acquire = createResearchAcquirer({ db, HttpsError, serverTimestamp, now, kind, datasetKind,
    cacheRef, observe: test || trusted ? observe : undefined, authorize: trusted ? (tx, path) => authorityToken.check(tx, path) : test ? authorize : undefined, authorityToken });
  const cursorRef = root.collection("control").doc("discovery");
  const forecastRef = key => root.collection("forecasts").doc(hash(key));
  const pendingRef = key => root.collection("pending").doc(hash(key));
  const outcomeRef = key => root.collection("outcomes").doc(hash(key));

  function validReceipt(value, path, token = value?.meta?.acquisitionRef) {
    return value?.meta?.datasetKind === datasetKind && /^[0-9a-f-]{36}$/.test(token ?? "") &&
      value.meta.acquisitionRef === token && value.meta.httpStatus === 200 &&
      value.meta.requestUrl === "https://api.bigballsdata.com" + path &&
      typeof value.body === "string" && value.body.length <= 524_288 &&
      hash(Buffer.from(value.body, "base64")) === value.meta.sha256;
  }

  function readForecast(snapshot) {
    if (!snapshot.exists) return null;
    const raw = snapshot.get("nativePayload");
    const sha256 = snapshot.get("sha256");
    if (typeof raw !== "string" || hash(raw) !== sha256) return { exclusion: "invalid_forecast_fingerprint" };
    let value;
    try { value = JSON.parse(raw); } catch { return { exclusion: "invalid_forecast_payload" }; }
    if (value?.contract !== contract || value.datasetKind !== datasetKind || value.timing !== "schedule_only" ||
        snapshot.get("mode") !== mode) return { exclusion: "invalid_forecast_scope" };
    const preservedAt = mode === "retained-replay" ? snapshot.get("originalPreservedAt") : snapshot.get("createdAt")?.toMillis();
    if (!(preservedAt >= value.generatedAt && preservedAt < value.deadline)) {
      return { exclusion: preservedAt >= value.deadline ? "late_preservation" : "invalid_preservation_time", sha256 };
    }
    return { value, sha256, preservedAt };
  }

  async function quarantine(key) {
    await db.runTransaction(async tx => {
      const current = readForecast(await tx.get(forecastRef(key)));
      const pending = await tx.get(pendingRef(key));
      const exclusion = root.collection("exclusions").doc(hash(key));
      const existing = await tx.get(exclusion);
      if (current && !current.exclusion) return;
      if (!existing.exists) tx.create(exclusion, { key, reason: current?.exclusion ?? "missing_forecast",
        forecastSha256: current?.sha256 ?? null, createdAt: serverTimestamp() });
      if (pending.exists) tx.delete(pending.ref);
    });
  }

  return {
    async inspect(profile, ttl, validate) {
      if (!test) fail("failed-precondition", "Offline planning requires the synthetic emulator.");
      const path = requestPath(profile);
      const snapshot = await cacheRef(path).get();
      if (!snapshot.exists) return { state: "missing" };
      if (snapshot.get("datasetKind") !== datasetKind) return { state: "invalid" };
      const time = now();
      const raw = snapshot.get("payload");
      let stale = false;
      if (raw !== undefined) {
        try {
          const value = JSON.parse(raw);
          const age = time - Date.parse(value.meta.retrievedAtUtc);
          if (!Number.isFinite(age) || age < 0) return { state: "invalid" };
          // Validate the historical receipt against its original capture time.
          const payload = validate(value, path, time);
          if (age < ttl) return { state: "fresh", payload };
          stale = true;
        } catch {
          return { state: "invalid" };
        }
      }
      const state = snapshot.get("state");
      if (state === "pending") return { state: snapshot.get("expiresAt") > time ? "reserved" : "held_uncertain" };
      if (state === "failed") return { state: snapshot.get("rateLimitSource") === "verified_transport_429" ?
        "temporarily_unavailable" : "held_uncertain" };
      return { state: stale ? "stale" : "invalid" };
    },
    quota() {
      if (!test && !trusted) fail("failed-precondition", "Research quota requires trusted execution.");
      return readAcquisitionQuota(db, kind, now(), trusted ? 12 : undefined);
    },
    dailyAccounting(date) {
      if (!test && !trusted) fail("failed-precondition", "Research reporting requires trusted execution.");
      return readAcquisitionAccounting(db, kind, date);
    },
    async attemptReport(paths) {
      if (!test && !trusted) fail("failed-precondition", "Research reporting requires trusted execution.");
      const rows = paths.length ? await db.getAll(...paths.map(path => db.doc(path))) : [];
      const count = state => rows.filter(row => row.get("state") === state).length;
      return { committedReservations: rows.filter(row => row.exists).length, successful: count("succeeded"),
        rateLimited: count("rate_limited"), failedOrUncertain: count("uncertain") + count("dispatch_intent") + count("wire_admitted"),
        withoutDispatchIntent: count("reserved") };
    },
    peekForecast(key) {
      return forecastRef(key).get().then(readForecast);
    },
    async continuation() {
      if (!test && !trusted) fail("failed-precondition", "Research continuation requires trusted execution.");
      const work = root.collection("work");
      const time = now();
      const [scheduled, expiry] = await Promise.all([
        work.where("nextEligibleAt", ">=", 0).orderBy("nextEligibleAt").limit(25).get(),
        work.where("expiresAt", ">=", 0).orderBy("expiresAt").limit(1).get()
      ]);
      const truncated = scheduled.size > 24;
      const ready = scheduled.docs.slice(0, 24).filter(row => row.get("deadline") > time);
      const expiryAt = expiry.docs[0]?.get("expiresAt") ?? Infinity;
      // If the indexed prefix is obscured, the expiry sweep clears up to 24
      // rows per admitted batch. Keep it due until the prefix is visible.
      const nextAt = Math.min(ready[0]?.get("nextEligibleAt") ?? (truncated ? time : Infinity), expiryAt);
      return { nextAt: Number.isFinite(nextAt) ? nextAt : null, actionable: ready.length, truncated };
    },
    async getDisposition(key) {
      return (await root.collection("work").doc(hash(key)).get()).data();
    },
    async checkpoint(token, key, data) {
      const ref = root.collection("work").doc(hash(key));
      await db.runTransaction(async tx => {
        const lease = await tx.get(cursorRef);
        if (lease.get("token") !== token || !(lease.get("until") > now())) fail("aborted", "Discovery lease expired.");
        if (trusted) await authorityToken.check(tx);
        const terminal = ["completed", "ineligible", "expired"].includes(data.state);
        tx.set(ref, { key, ...data, expiresAt: terminal ? null : data.deadline, updatedAt: serverTimestamp() });
      });
    },
    async expireWork(token) {
      await db.runTransaction(async tx => {
        const lease = await tx.get(cursorRef);
        const time = now();
        if (lease.get("token") !== token || !(lease.get("until") > time)) fail("aborted", "Discovery lease expired.");
        const due = await tx.get(root.collection("work").where("expiresAt", "<=", time).orderBy("expiresAt").limit(24));
        if (trusted) await authorityToken.check(tx);
        if (due.empty) return;
        const forecasts = await tx.getAll(...due.docs.map(doc => forecastRef(doc.get("key"))));
        due.docs.forEach((document, i) => {
          const saved = readForecast(forecasts[i]);
          const preserved = saved && !saved.exclusion;
          tx.update(document.ref, { state: preserved ? "completed" : "expired",
            reason: preserved ? "preserved" : "forecast_window_closed", priorState: document.get("state"),
            expiresAt: null, nextEligibleAt: null, updatedAt: serverTimestamp() });
        });
      });
    },
    async claimDiscovery(scope) {
      const token = randomUUID();
      const claim = await db.runTransaction(async tx => {
        const previous = await tx.get(cursorRef);
        if (trusted) await authorityToken.check(tx, undefined, false);
        if (previous.get("until") > now()) return null;
        const cursor = previous.get("scope") === scope ? previous.get("cursor") : null;
        const until = now() + 35_000;
        tx.set(cursorRef, { scope, cursor: cursor ?? null, token, until });
        return { token, cursor: cursor ?? null, until };
      });
      if (trusted && claim) authorityToken.attachDiscovery(cursorRef, claim.token);
      return claim;
    },
    async releaseDiscovery(token, cursor) {
      await db.runTransaction(async tx => {
        const current = await tx.get(cursorRef);
        if (current.get("token") === token && current.get("until") > now()) {
          if (trusted) await authorityToken.check(tx);
          tx.update(cursorRef, { cursor, until: 0 });
        }
      });
    },
    async acquire(profile, ttl, dispatch, canStart, observeAttempt) {
      if (mode === "retained-replay") fail("failed-precondition", "Retained replay cannot acquire evidence.");
      if (trusted && !profileAllowed(authorityToken, profile.type)) fail("permission-denied", "Provider profile is not authorized.");
      const path = requestPath(profile);
      return acquire(path, cached => {
        if (!validReceipt(cached, path)) fail("data-loss", "Invalid cached acquisition receipt.");
        const age = now() - Date.parse(cached.meta.retrievedAtUtc);
        if (!Number.isFinite(age) || age < 0) fail("data-loss", "Invalid cached acquisition time.");
        return age < ttl;
      }, async (_previous, token) => {
        const captured = await dispatch(profile, token);
        if (!validReceipt(captured, path, token)) fail("data-loss", "Invalid genuine acquisition receipt.");
        return captured;
      }, canStart, observeAttempt);
    },
    async get(key) {
      const record = readForecast(await forecastRef(key).get());
      if (record?.exclusion) await quarantine(key);
      return record;
    },
    async create(value, replay, discoveryToken, canCommit = () => true) {
      if (value?.contract !== contract || value.kind !== "forecast" || value.datasetKind !== datasetKind ||
          value.timing !== "schedule_only" || (value.target?.actualTipOffUtc !== null) ||
          !(value.cutoff <= value.generatedAt && value.generatedAt < value.deadline) ||
          !Array.isArray(value.receipts) || !value.receipts.length ||
          !Array.isArray(value.historicalProvenance?.sources) || !value.historicalProvenance.sources.length ||
          [...value.receipts, ...value.historicalProvenance.sources].some(receipt =>
            receipt.datasetKind !== datasetKind || !(Date.parse(receipt.retrievedAtUtc) < value.cutoff))) {
        fail("failed-precondition", "Invalid genuine native forecast.");
      }
      const key = value.target.matchId + ":" + value.target.playerId;
      const nativePayload = JSON.stringify(value);
      const sha256 = hash(nativePayload);
      if (Buffer.byteLength(nativePayload) > 800_000) fail("resource-exhausted", "Native forecast exceeds storage bound.");
      if (mode === "retained-replay" ? replay?.forecastSha256 !== sha256 || replay?.datasetKind !== "genuine" ||
          !(replay.preservedAt >= value.generatedAt && replay.preservedAt < value.deadline) : replay !== undefined) {
        fail("failed-precondition", "Invalid replay provenance.");
      }
      const ref = forecastRef(key);
      const inserted = await db.runTransaction(async tx => {
        const existing = await tx.get(ref);
        if (discoveryToken !== undefined) {
          const lease = await tx.get(cursorRef);
          if (lease.get("token") !== discoveryToken || !(lease.get("until") > now())) {
            fail("aborted", "Discovery lease expired.");
          }
        }
        if (existing.exists) {
          if (mode === "retained-replay" && existing.get("sha256") !== sha256) fail("already-exists", "Conflicting replay forecast.");
          return false;
        }
        if (test) await assertAcquisitionAuthority(db, tx, kind, authorityToken, now());
        if (test && authorize) await authorize(tx);
        if (trusted) await authorityToken.check(tx);
        if (!canCommit()) fail("deadline-exceeded", "Research worker was stopped.");
        if (mode !== "retained-replay" && now() >= value.deadline) fail("failed-precondition", "Forecast preservation window closed.");
        tx.create(ref, { nativePayload, sha256, mode, createdAt: serverTimestamp(),
          ...(replay && { originalPreservedAt: replay.preservedAt }) });
        tx.create(pendingRef(key), { key, checkAfter: value.target.scheduledStartAt });
        return true;
      });
      if ((test || trusted) && inserted) await observe?.("after_forecast", key);
      const record = readForecast(await ref.get());
      if (record?.exclusion) await quarantine(key);
      return { inserted: inserted && !record?.exclusion, record };
    },
    async due(asOf) {
      const query = await root.collection("pending").where("checkAfter", "<=", asOf).orderBy("checkAfter").limit(batch + 1).get();
      const documents = query.docs.slice(0, batch);
      const records = documents.length ? await db.getAll(...documents.map(doc => forecastRef(doc.get("key")))) : [];
      return Promise.all(records.map(async (snapshot, index) => {
        const key = documents[index].get("key");
        const record = readForecast(snapshot);
        if (!record || record.exclusion) {
          await quarantine(key);
          return { key, exclusion: record?.exclusion ?? "missing_forecast" };
        }
        return record;
      }));
    },
    async pending(asOf) {
      const queue = root.collection("pending");
      const [due, future] = await Promise.all([
        queue.where("checkAfter", "<=", asOf).limit(1).get(), queue.where("checkAfter", ">", asOf).limit(1).get()
      ]);
      return { dueRemaining: !due.empty, waiting: !future.empty, discoveryPending: false };
    },
    async defer(key, checkAfter) {
      const ref = pendingRef(key);
      await db.runTransaction(async tx => {
        const current = await tx.get(ref);
        if (current.exists && current.get("checkAfter") < checkAfter) tx.update(ref, { checkAfter });
      });
    },
    async observeTerminal(matchId, result) {
      const status = result.status === "missing_box" ? "finished" : result.status;
      if (!["finished", "cancelled"].includes(status) || result.lifecycleStatus !== status ||
          result.lifecycleReceipt?.datasetKind !== datasetKind) fail("failed-precondition", "Invalid terminal lifecycle evidence.");
      const ref = root.collection("terminalFixtures").doc(hash(matchId));
      return db.runTransaction(async tx => {
        const previous = await tx.get(ref);
        if (previous.exists) return previous.get("status") === status;
        tx.create(ref, { status, lifecycleSha256: result.lifecycleReceipt.rawSha256, observedAt: result.lifecycleReceipt.observedAt,
          createdAt: serverTimestamp() });
        return true;
      });
    },
    async save(key, forecastSha256, result, originalSha256) {
      const cancelled = result.status === "cancelled";
      if (!immutableResultStatuses.has(result.status) || result.lifecycleStatus !== (cancelled ? "cancelled" : "finished") ||
          result.lifecycleReceipt?.datasetKind !== datasetKind ||
          (cancelled ? result.boxReceipt !== null || Object.hasOwn(result, "actuals") : result.boxReceipt?.datasetKind !== datasetKind)) {
        fail("failed-precondition", "An unresolved result cannot be frozen.");
      }
      const value = mode === "retained-replay" ? result : { contract, kind: "result", datasetKind,
        revision: 1, forecastSha256, previousSha256: null, ...result };
      const payload = JSON.stringify(value);
      const sha256 = hash(payload);
      if (value.forecastSha256 !== forecastSha256 || value.contract !== contract || value.kind !== "result" ||
          value.datasetKind !== datasetKind || value.revision !== 1 || value.previousSha256 !== null ||
          (mode === "retained-replay" && originalSha256 !== sha256)) fail("failed-precondition", "Invalid native result linkage.");
      if (Buffer.byteLength(payload) > 800_000) fail("resource-exhausted", "Native result exceeds storage bound.");
      const ref = outcomeRef(key);
      return db.runTransaction(async tx => {
        const forecast = readForecast(await tx.get(forecastRef(key)));
        const old = await tx.get(ref);
        if (forecast?.sha256 !== forecastSha256 ||
            !(forecast.preservedAt < value.lifecycleReceipt.observedAt &&
              (cancelled || value.lifecycleReceipt.observedAt <= value.boxReceipt.observedAt))) fail("failed-precondition", "Native result predates forecast.");
        if (old.exists) {
          const saved = JSON.parse(old.get("nativePayload"));
          if (saved.forecastSha256 !== forecastSha256 || saved.status !== value.status ||
              saved.lifecycleReceipt.rawSha256 !== value.lifecycleReceipt.rawSha256 ||
              saved.boxReceipt?.rawSha256 !== value.boxReceipt?.rawSha256) {
            fail("already-exists", "Conflicting immutable native outcome.");
          }
          return false;
        }
        tx.create(ref, { nativePayload: payload, sha256, forecastSha256, key, mode, createdAt: serverTimestamp() });
        tx.delete(pendingRef(key));
        return true;
      });
    },
    async recent() {
      const outcomes = await root.collection("outcomes").orderBy("createdAt", "desc").limit(batch).get();
      if (outcomes.empty) return [];
      const forecasts = await db.getAll(...outcomes.docs.map(doc => forecastRef(doc.get("key"))));
      return outcomes.docs.flatMap((doc, index) => {
        const record = readForecast(forecasts[index]);
        if (!record || record.exclusion) return [];
        const payload = doc.get("nativePayload");
        const result = JSON.parse(payload);
        if (hash(payload) !== doc.get("sha256") || record?.sha256 !== doc.get("forecastSha256") ||
            result.forecastSha256 !== record.sha256 || result.datasetKind !== datasetKind) {
          fail("data-loss", "Native result fingerprint mismatch.");
        }
        return [{ forecast: record.value, result, qualification: "schedule_only", outcomeSha256: doc.get("sha256") }];
      });
    }
  };
}

module.exports = { createBigBallsStore };
