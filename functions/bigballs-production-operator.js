"use strict";

const fs = require("node:fs");
const { GoogleAuth } = require("google-auth-library");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { HttpsError } = require("firebase-functions/v2/https");
const { createGenuineResearchRuntime } = require("./bigballs-genuine-runtime");
const { productionScope } = require("./bigballs-production-entry");

function createSchedulerLifecycle({ scope, request }) {
  const url = "https://cloudscheduler.googleapis.com/v1/" + scope.job;
  const read = async () => {
    const { data } = await request({ method:"GET", url });
    if (data?.name !== scope.job || data.httpTarget?.uri !== scope.audience ||
        data.httpTarget?.oidcToken?.audience !== scope.audience ||
        data.httpTarget?.oidcToken?.serviceAccountEmail !== scope.schedulerEmail) throw new Error("Scheduler target mismatch.");
    return data.state;
  };
  return async decision => {
    if (decision.action === "none") return "unchanged";
    if (decision.action !== "pause" || decision.job !== scope.job) throw new Error("Scheduler shutdown requires review.");
    const state = await read();
    if (state === "PAUSED") return "paused";
    if (state !== "ENABLED") throw new Error("Scheduler state requires review.");
    try {
      await request({ method:"POST", url:url + ":pause", data:{} });
    } catch {
      // The write outcome can be ambiguous. A fresh exact-job read settles it.
    }
    if (await read() !== "PAUSED") throw new Error("Scheduler shutdown unconfirmed.");
    return "paused";
  };
}

function createDeadlineReconciler({ scope, pause, deadline, now = Date.now }) {
  if (!Number.isSafeInteger(deadline) || deadline <= 0 ||
      !/^https:\/\/[a-z0-9-]+\.run\.app$/.test(scope.audience ?? "")) throw new Error("Approved deadline and exact target required.");
  return async () => {
    const current = now();
    if (current < deadline) return "not_due";
    if (await pause({ action:"pause", job:scope.job }) !== "paused") throw new Error("Deadline shutdown unconfirmed.");
    // Flag delays beyond the proposed five-minute grace so a supervisor can
    // distinguish late recovery from timely confirmation.
    return now() >= deadline + 5 * 60_000 ? "paused_late" : "paused";
  };
}

function schedulerPause(scope) {
  const auth = new GoogleAuth({ scopes:["https://www.googleapis.com/auth/cloud-platform"] });
  return createSchedulerLifecycle({ scope, request:options => auth.request({ ...options, timeout:5000, retry:false }) });
}

async function main(args, env = process.env) {
  const [action, ...paths] = args;
  const counts = { provision:2, start:1, retire:0, reconcile:0, "pause-deadline":0 };
  if (!Object.hasOwn(counts, action) || paths.length !== counts[action] || env.FUNCTIONS_EMULATOR ||
      env.FIRESTORE_EMULATOR_HOST || env.NBA_RESEARCH_OPERATOR_PROJECT !== "nba-betting-tracker-3979d") {
    throw new Error("Explicit production operator context required.");
  }
  const scope = productionScope(env);
  if (action === "pause-deadline") {
    return createDeadlineReconciler({ scope, pause:schedulerPause(scope),
      deadline:Number(env.NBA_RESEARCH_LIFECYCLE_DEADLINE_MS) })();
  }
  const app = initializeApp({ projectId:scope.projectId });
  const control = createGenuineResearchRuntime({ db:getFirestore(app), scope,
    verifierKey:Buffer.from(env.NBA_RESEARCH_PUBLIC_KEY ?? "", "base64").toString("utf8"),
    keyId:env.NBA_RESEARCH_KEY_ID, ownerUid:env.NBA_RESEARCH_OWNER_UID, HttpsError,
    serverTimestamp:FieldValue.serverTimestamp });
  const read = path => JSON.parse(fs.readFileSync(path, "utf8"));
  switch (action) {
    case "provision":
      await control.provisionStopped(read(paths[0]), read(paths[1]));
      return "provisioned_stopped";
    case "start":
      await control.activateProvisioned(read(paths[0]));
      return "started";
    case "retire":
      await control.retire();
      return "retired";
    case "reconcile": {
      return schedulerPause(scope)(await control.inspectShutdown());
    }
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then(result => {
    console.log(result);
    if (result === "paused_late") process.exitCode = 2;
  }).catch(() => {
    console.error("Research operator action failed or requires independent confirmation.");
    process.exitCode = 1;
  });
}
module.exports = { createSchedulerLifecycle, createDeadlineReconciler };
