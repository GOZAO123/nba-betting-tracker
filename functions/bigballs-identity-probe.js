"use strict";

const { verifySchedulerIdentity } = require("./bigballs-genuine-runtime");
const { eventSlot } = require("./bigballs-trusted-runtime");

const maxWindowMs = 15 * 60_000;
const identifier = /^[a-z][a-z0-9-]{0,62}$/;

function createIdentityProbe({ env, scope, secretAttached, verifyIdToken, verifyRuntimeIdentity, now }) {
  // The probe has no database, authority, credential, transport or worker dependencies.
  return async ({ oidc, scheduleTime, revision }) => {
    const start = Number(env.NBA_RESEARCH_IDENTITY_PROBE_START_MS);
    const end = Number(env.NBA_RESEARCH_IDENTITY_PROBE_END_MS);
    const service = env.NBA_RESEARCH_IDENTITY_PROBE_SERVICE;
    const time = now();
    if (secretAttached || env.NBA_RESEARCH_ENABLED === "true" || env.FUNCTIONS_EMULATOR || env.FIRESTORE_EMULATOR_HOST ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 ||
        end <= start || end - start > maxWindowMs || time < start || time >= end ||
        !identifier.test(service ?? "") || !/^\d{10,30}$/.test(scope.schedulerSubject ?? "") ||
        !/^https:\/\/[a-z0-9-]+\.run\.app$/.test(scope.audience ?? "")) return 503;
    const slot = eventSlot({ scheduleTime }, time);
    // Allow a check just after the selected slot, including setup seconds.
    if (!identifier.test(revision ?? "") || slot === null || slot < start || slot >= end) return 403;
    if (!await verifySchedulerIdentity(oidc, verifyIdToken, scope, time)) return 403;
    const observed = await verifyRuntimeIdentity();
    const completed = now();
    if (completed < start || completed >= end) return 503;
    return observed?.projectId === scope.projectId && observed.principal === scope.runtimePrincipal &&
      observed.service === service && observed.release === revision && revision.startsWith(service + "-") ? 200 : 403;
  };
}

module.exports = { createIdentityProbe };
