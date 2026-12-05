"use strict";

const https = require("node:https");
const { OAuth2Client } = require("google-auth-library");
const { onRequest, HttpsError } = require("firebase-functions/v2/https");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { createIdentityProbe } = require("./bigballs-identity-probe");
const { defineSecret } = require("firebase-functions/params");
const { createGenuineResearchRuntime, googleIdTokenVerifier } = require("./bigballs-genuine-runtime");

const projectId = "nba-betting-tracker-3979d";
const runtimePrincipal = "nba-research-worker@" + projectId + ".iam.gserviceaccount.com";
const schedulerEmail = "nba-research-scheduler@" + projectId + ".iam.gserviceaccount.com";
const jobId = "nba-trusted-research";
const job = "projects/" + projectId + "/locations/europe-west1/jobs/" + jobId;
const secret = defineSecret("BIGBALLS_RESEARCH_PROVIDER_KEY");
// A future independently approved secret-bound source release must opt in here.
const attachProviderSecret = false;

function productionScope(env) {
  return Object.freeze({ projectId, databaseId:"(default)", runtimePrincipal, schedulerEmail, job,
    schedulerSubject:env.NBA_RESEARCH_SCHEDULER_SUBJECT, audience:env.NBA_RESEARCH_AUDIENCE,
    release:env.NBA_RESEARCH_APPROVED_REVISION, providerScope:env.NBA_RESEARCH_PROVIDER_SCOPE,
    authorityId:env.NBA_RESEARCH_AUTHORITY, secretBinding:secret.name });
}

function providerRequester(url, options) {
  const target = new URL(url);
  if (target.origin !== "https://api.bigballsdata.com" || target.username || target.password || target.hash ||
      options.method !== "GET" || options.redirect !== "manual") throw new Error("Invalid provider request.");
  return new Promise((resolve, reject) => {
    const req = https.request(target, { method:"GET", agent:false, signal:options.signal, headers:options.headers }, response => {
      resolve({ status:response.statusCode, url, redirected:false,
        headers:{ get:name => response.headers[name.toLowerCase()] ?? null }, body:response });
    });
    req.on("error", reject);
    req.end();
  });
}

async function metadata(path) {
  const response = await fetch("http://169.254.169.254/computeMetadata/v1/" + path,
    { headers:{ "Metadata-Flavor":"Google" }, redirect:"error", signal:AbortSignal.timeout(1500) });
  if (!response.ok || response.headers.get("metadata-flavor") !== "Google") throw new Error("Runtime identity unavailable.");
  return (await response.text()).trim();
}

function runtimeIdentity(env, readMetadata = metadata) {
  return async () => {
    if (!env.K_REVISION || !env.K_SERVICE || env.FUNCTIONS_EMULATOR || env.FIRESTORE_EMULATOR_HOST) return null;
    const [projectId, principal] = await Promise.all([
      readMetadata("project/project-id"), readMetadata("instance/service-accounts/default/email")
    ]);
    // K_REVISION is supplied by Cloud Run. The signed release must identify the
    // independently reviewed deployed revision, including its image provenance.
    return { projectId, principal, service:env.K_SERVICE, release:env.K_REVISION };
  };
}

function createProductionHandler({ env, secretAttached, database, verifyIdToken, verifyRuntimeIdentity,
  readCredential, requester, loadNative, now = Date.now, elapsed }) {
  const scope = productionScope({ ...env, NBA_RESEARCH_APPROVED_REVISION:env.K_REVISION });
  const probe = createIdentityProbe({ env, scope, secretAttached, verifyIdToken, verifyRuntimeIdentity, now });
  return async function trustedResearch(req, res) {
    res.set("Cache-Control", "no-store");
    if (req.method !== "POST") return res.status(405).end();
    const unique = name => {
      const raw = req.rawHeaders ?? [];
      let count = 0;
      for (let i = 0; i < raw.length; i += 2) if (raw[i].toLowerCase() === name) count++;
      return count <= 1;
    };
    const authorization = req.get("authorization");
    const oidc = typeof authorization === "string" && /^Bearer [\w.-]{1,12000}$/.test(authorization)
      ? authorization.slice(7) : null;
    const scheduled = req.get("x-cloudscheduler-scheduletime");
    const invocationJob = req.get("x-cloudscheduler-jobname");
    const scheduleTime = typeof scheduled === "string" && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00)(?:\.0{1,9})?(?:Z|\+00:00)$/.test(scheduled)
      ? scheduled.slice(0, 19) + "Z" : null;
    if (!oidc || !scheduleTime || ![jobId, scope.job].includes(invocationJob) ||
        req.get("x-serverless-authorization") !== undefined ||
        !["authorization", "x-cloudscheduler-scheduletime", "x-cloudscheduler-jobname", "x-nba-probe-revision"].every(unique)) {
      return res.status(403).end();
    }
    if (env.NBA_RESEARCH_IDENTITY_PROBE === "true") {
      try {
        const status = await probe({ oidc, scheduleTime, revision:req.get("x-nba-probe-revision") });
        return status === 200 ? res.status(200).json({ status:"identity_verified" }) : res.status(status).end();
      } catch {
        return res.status(503).end();
      }
    }
    if (!secretAttached || env.NBA_RESEARCH_ENABLED !== "true") return res.status(204).end();
    if (!/^\d{10,30}$/.test(scope.schedulerSubject ?? "") ||
        !/^https:\/\/[a-z0-9-]+\.run\.app$/.test(scope.audience ?? "") ||
        !scope.release || !scope.providerScope || !scope.authorityId || !env.NBA_RESEARCH_OWNER_UID ||
        !env.NBA_RESEARCH_PUBLIC_KEY || !env.NBA_RESEARCH_KEY_ID ||
        env.FUNCTIONS_EMULATOR || env.FIRESTORE_EMULATOR_HOST) return res.status(503).end();
    try {
      const runtime = createGenuineResearchRuntime({ db:database(), scope,
        verifierKey:Buffer.from(env.NBA_RESEARCH_PUBLIC_KEY, "base64").toString("utf8"), keyId:env.NBA_RESEARCH_KEY_ID,
        verifyIdToken, verifyRuntimeIdentity, ownerUid:env.NBA_RESEARCH_OWNER_UID, HttpsError,
        serverTimestamp:FieldValue.serverTimestamp, loadNative, productionBinding:{ requester, readCredential },
        readEnvelope:async ref => (await ref.get()).get("envelope"),
        enabled:() => env.NBA_RESEARCH_ENABLED === "true", now, elapsed });
      const result = await runtime.run({ oidc, scheduleTime, job:scope.job });
      if (result.status === "invalid_invocation") return res.status(403).end();
      return res.status(204).end();
    } catch (error) {
      return res.status(error?.code === "permission-denied" ? 403 : 503).end();
    }
  };
}

function bindProductionExport(env = process.env) {
  const handler = createProductionHandler({ env, secretAttached:attachProviderSecret,
    database:() => getFirestore(), verifyIdToken:googleIdTokenVerifier(new OAuth2Client()),
    verifyRuntimeIdentity:runtimeIdentity(env), readCredential:() => secret.value(), requester:providerRequester,
    loadNative:() => import("./research-models/tools/bigballs-backend-native.mjs") });
  return onRequest({ region:"europe-west1", invoker:"private", serviceAccount:runtimePrincipal,
    minInstances:0, maxInstances:1, concurrency:1, memory:"256MiB", timeoutSeconds:25,
    ...(attachProviderSecret ? { secrets:[secret] } : {}) }, handler);
}

module.exports = { bindProductionExport, createProductionHandler, productionScope, runtimeIdentity };
