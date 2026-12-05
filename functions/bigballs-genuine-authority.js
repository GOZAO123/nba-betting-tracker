"use strict";

const { createHash, createPublicKey, verify } = require("node:crypto");

const proofBrand = new WeakMap();
const leases = new WeakMap();
const hash = value => createHash("sha256").update(value).digest("hex");
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const hex = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const profiles = Object.freeze(["box", "fixtures", "history", "profile", "roster", "teamHistory"]);
const requiredNumbers = Object.freeze({ utcReservations: 12, pacificBatches: 2, payloadBytes: 64 * 1024 * 1024,
  intervalMs: 900_000, runMs: 20_000, maximumInstances: 1, minimumInstances: 0, concurrency: 1,
  maxJobs: 1, dailyReadCredits: 15_000, dailyWriteCredits: 5_000 });
const scopeKeys = ["projectId", "runtimePrincipal", "schedulerSubject", "schedulerEmail", "audience",
  "release", "providerScope", "authorityId", "job", "secretBinding"];
const bad = (code, message) => Object.assign(new Error(message), { code });

function readActivation(envelope, { publicKey, keyId, scope }, now) {
  try {
    if (envelope?.keyId !== keyId || typeof envelope.payload !== "string" || envelope.payload.length > 12_000 ||
        !/^[a-zA-Z0-9_-]+$/.test(envelope.payload) || !/^[a-zA-Z0-9_-]{86}$/.test(envelope.signature ?? "")) return null;
    const raw = Buffer.from(envelope.payload, "base64url");
    const signature = Buffer.from(envelope.signature, "base64url");
    const key = publicKey?.type === "public" ? publicKey : createPublicKey(publicKey);
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, raw, key, signature)) return null;
    const proof = JSON.parse(raw.toString("utf8"));
    if (!raw.equals(Buffer.from(JSON.stringify(proof))) || proof.type !== "bigballs-activation-v1" ||
        !scopeKeys.every(name => typeof scope[name] === "string" && scope[name].length > 0 && proof[name] === scope[name]) ||
        (scope.databaseId !== undefined && proof.databaseId !== scope.databaseId) ||
        !hex(proof.cutoverSha256) || !hex(proof.ownerApprovalSha256) ||
        proof.legacySuspendedAndDrained !== true || proof.revocation !== "durable-stop-and-retire" ||
        !isTime(proof.notBefore) || !isTime(proof.expiresAt) || proof.notBefore > now || proof.expiresAt <= now ||
        proof.expiresAt - proof.notBefore > 7 * 86_400_000 ||
        !Number.isSafeInteger(proof.maxAdmissions) || proof.maxAdmissions < 1 || proof.maxAdmissions > 8 ||
        !Array.isArray(proof.profiles) || !proof.profiles.length || new Set(proof.profiles).size !== proof.profiles.length ||
        proof.profiles.some(name => !profiles.includes(name)) ||
        !Object.entries(requiredNumbers).every(([name, value]) => proof.limits?.[name] === value)) return null;
    const authenticated = Object.freeze({ ...proof, profiles: Object.freeze(proof.profiles), limits: requiredNumbers });
    proofBrand.set(authenticated, hash(Buffer.concat([raw, signature])));
    return authenticated;
  } catch {
    return null;
  }
}

function verifyStartApproval(envelope, { publicKey, keyId }, proof, now, provisionedAt) {
  try {
    if (envelope?.keyId !== keyId || typeof envelope.payload !== "string" ||
        !/^[a-zA-Z0-9_-]{1,2048}$/.test(envelope.payload) || !/^[a-zA-Z0-9_-]{86}$/.test(envelope.signature ?? "")) return false;
    const bytes = Buffer.from(envelope.payload, "base64url");
    const approval = JSON.parse(bytes.toString("utf8"));
    const key = publicKey?.type === "public" ? publicKey : createPublicKey(publicKey);
    return key.asymmetricKeyType === "ed25519" && bytes.equals(Buffer.from(JSON.stringify(approval))) &&
      verify(null, bytes, key, Buffer.from(envelope.signature, "base64url")) &&
      approval.type === "bigballs-start-v1" && approval.proofDigest === activationDigest(proof) &&
      approval.ownerApprovalSha256 === proof.ownerApprovalSha256 && isTime(approval.issuedAt) &&
      isTime(provisionedAt) && approval.issuedAt >= Math.max(provisionedAt, proof.notBefore) && approval.issuedAt <= now &&
      approval.expiresAt === proof.expiresAt && now < approval.expiresAt;
  } catch {
    return false;
  }
}

function activationDigest(proof) {
  return proofBrand.get(proof);
}

function genuineAuthorityRef(db) {
  return db.doc("bigBallsGenuineRuntime/authority");
}

function authorityMatches(state, proof) {
  return !!activationDigest(proof) && state.get("proofDigest") === activationDigest(proof) &&
    state.get("providerScope") === proof.providerScope && state.get("authorityId") === proof.authorityId &&
    state.get("cutoverSha256") === proof.cutoverSha256 && state.get("stopped") === false &&
    state.get("retired") === false;
}

function createExecutionContext({ db, proof, operation, coordinator, now, elapsedAllowed, rehearsal }) {
  if (!activationDigest(proof)) throw bad("permission-denied", "Authenticated activation proof required.");
  const ref = genuineAuthorityRef(db);
  let discovery;
  const context = Object.freeze({
    db, proofDigest: activationDigest(proof), operation, coordinator, rehearsal,
    attachDiscovery(discoveryRef, token) {
      if (discovery) throw bad("aborted", "Discovery ownership already assigned.");
      discovery = { ref: discoveryRef, token };
    },
    async check(tx, path, requireDiscovery = true) {
      const current = await (tx ? tx.get(ref) : ref.get());
      const cursor = requireDiscovery && discovery ? await (tx ? tx.get(discovery.ref) : discovery.ref.get()) : null;
      const time = now();
      const operationalEnd = current.get("operationalEnd");
      const coordinatorEnd = current.get("coordinatorEnd");
      if (!authorityMatches(current, proof) || time < proof.notBefore || time >= proof.expiresAt ||
          !elapsedAllowed() || current.get("operation") !== operation || current.get("coordinator") !== coordinator ||
          !isTime(operationalEnd) || !isTime(coordinatorEnd) || operationalEnd <= time || coordinatorEnd <= time ||
          (requireDiscovery && (!cursor || cursor.get("token") !== discovery.token || !(cursor.get("until") > time)))) {
        throw bad("aborted", "Required genuine execution ownership is unavailable.");
      }
      if (path && current.get("holds").includes(hash(path))) {
        throw Object.assign(bad("failed-precondition", "Provider uncertainty requires review."), { disposition: "held_uncertain" });
      }
      return proof.limits.utcReservations;
    }
  });
  leases.set(context, proof);
  return context;
}

function isGenuineExecution(context) {
  return leases.has(context);
}

function profileAllowed(context, type) {
  return leases.get(context)?.profiles.includes(type) === true;
}

module.exports = { verifyStartApproval, readActivation, activationDigest, genuineAuthorityRef, authorityMatches, createExecutionContext,
  isGenuineExecution, profileAllowed, requiredNumbers };
