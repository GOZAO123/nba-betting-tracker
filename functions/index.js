"use strict";
// Firebase backend (NBA-33, 10 Dec 2026): one scheduled function, betanoSnapshotTick.
// The old OddsPapi diagnostics and the research ledger were retired with the app's old tabs;
// their records are exported in nba-betting-data/exports/research-ledger.json.
const { HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { defineSecret } = require("firebase-functions/params");

initializeApp();

const oddsPapiKey = defineSecret("ODDSPAPI_API_KEY");

// Safety Update 32.9 — persistent OddsPapi budget, now used only by betanoSnapshotTick.
// In-memory caches alone are not a spend guard: cloud instance restarts clear them.
// Reserve the MAXIMUM requests a diagnostic might send before any outbound call.
// The document is server-only and every increment is transactional across instances.
const { ODDSPAPI_REQUESTS_PER_UTC_DAY, budgetAllows } = require("./oddspapi-budget");

async function reserveDiagnosticRequests(amount, source = "nba") {
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > 2) {
    throw new HttpsError("invalid-argument", "Invalid diagnostic request reservation.");
  }
  const utcDay = new Date().toISOString().slice(0, 10);
  const db = getFirestore();
  const ref = db.doc("_internal/oddsPapiDailyDiagnosticBudget");
  try {
    return await db.runTransaction(async (transaction) => {
      const snap = await transaction.get(ref);
      const previous = snap.exists ? snap.data() : null;
      const sameDay = previous?.utcDay === utcDay;
      if (sameDay && (!Number.isSafeInteger(previous.reserved) || previous.reserved < 0)) {
        throw new HttpsError("failed-precondition", "Invalid API budget record; requests blocked.");
      }
      const reserved = sameDay ? previous.reserved : 0;
      const hockey = sameDay && Number.isSafeInteger(previous.hockey) ? previous.hockey : 0;
      if (!budgetAllows({ reserved, hockey }, source, amount)) {
        throw new HttpsError(
          "resource-exhausted",
          "Daily OddsPapi diagnostic safety limit reached. No external API request was made."
        );
      }
      const newReserved = reserved + amount;
      transaction.set(ref, {
        utcDay,
        reserved: newReserved,
        hockey: hockey + (source === "hockey" ? amount : 0),
        limit: ODDSPAPI_REQUESTS_PER_UTC_DAY,
        lastReservedAt: new Date().toISOString()
      });
      return { utcDay, remaining: ODDSPAPI_REQUESTS_PER_UTC_DAY - newReserved };
    }, { maxAttempts: 5 });
  } catch (error) {
    if (error instanceof HttpsError) throw error;
    // Fail closed on Firestore errors: no verified budget means no paid API calls.
    throw new HttpsError("unavailable", "Could not check the OddsPapi budget. No API request was made.");
  }
}

// NBA-40 — four pre-game Betano snapshots a day, owner-approved on 12 Dec 2026 (replacing
// NBA-19's morning + closing): 2h30, 1h30, 45 and 15 minutes before the first tip-off, read
// from ESPN. The tick runs every 15 minutes but only calls OddsPapi when a snapshot is due:
// normally 4 requests a day, at most 2 attempts per snapshot, always through the shared
// 6-a-day guard above. Deploying it is a separate, owner-approved step.
// NBA-31: right after a saved snapshot, start the GitHub daily run (GitHub's own schedule
// drops runs). Fine-grained token, Actions: write on nba-betting-data only; never logged.
const { runSnapshotTick } = require("./betano-snapshot");
const { runHockeyOddsTick } = require("./hockey-odds");
const { startDailyRun, startHockeyRun } = require("./github-dispatch");
const githubDispatchToken = defineSecret("GITHUB_DISPATCH_TOKEN");
const betanoCatalogue = require("./betano-catalogue.json");
exports.betanoSnapshotTick = onSchedule(
  {
    schedule: "*/15 * * * *", timeZone: "Europe/Lisbon",
    region: "europe-west1", secrets: [oddsPapiKey, githubDispatchToken], maxInstances: 1, concurrency: 1,
    timeoutSeconds: 300, memory: "256MiB", retryCount: 0
  },
  async () => {
    try {
      const result = await runSnapshotTick({
        db: getFirestore(), nowMs: Date.now(), catalogue: betanoCatalogue,
        reserve: reserveDiagnosticRequests, getApiKey: () => oddsPapiKey.value(),
        fetchImpl: (...args) => fetch(...args), serverTimestamp: () => FieldValue.serverTimestamp(),
        afterSnapshot: () => startDailyRun({ fetchImpl: (...args) => fetch(...args), token: githubDispatchToken.value() }),
        preferred: "betano.pt"   // NBA-42 (16 Dec): Betano first; bwin.pt for the day when Betano has too few lines
      });
      // Counts only: no key, URL, player names or prices in the logs.
      if (result.ran || result.error) console.info("Betano snapshot", result);
    } catch (error) {
      console.warn("Betano snapshot skipped", { reason: error instanceof HttpsError ? error.code : "error" });
    }
    // Hockey odds (owner, 18 Dec 2026): one-time setup, then 1 request a day at ~15:45 Lisbon.
    try {
      const hockey = await runHockeyOddsTick({
        db: getFirestore(), nowMs: Date.now(), reserve: (n) => reserveDiagnosticRequests(n, "hockey"),
        getApiKey: () => oddsPapiKey.value(), fetchImpl: (...args) => fetch(...args), serverTimestamp: () => FieldValue.serverTimestamp(),
        startRun: () => startHockeyRun({ fetchImpl: (...args) => fetch(...args), token: githubDispatchToken.value() })
      });
      if (hockey.ran || hockey.error || hockey.slotRun) console.info("Hockey odds", hockey);
    } catch (error) {
      console.warn("Hockey odds skipped", { reason: error instanceof HttpsError ? error.code : "error" });
    }
  }
);

