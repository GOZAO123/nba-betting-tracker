"use strict";

const { createHash } = require("node:crypto");

const origin = "https://api.bigballsdata.com";
const version = "2026-11-09";
const maxBytes = 384 * 1024;
const nba = "sport=basketball&league=nba";
const uuid = value => {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value) ||
      value === "00000000-0000-0000-0000-000000000000") throw new Error("Invalid provider identity.");
  return value;
};
const day = value => {
  const time = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(value) : NaN;
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) throw new Error("Invalid provider date.");
  return value;
};
const season = value => {
  if (!Number.isInteger(value) || value < 2000 || value > 2100) throw new Error("Invalid provider season.");
  return value;
};

function requestPath(profile) {
  switch (profile?.type) {
    case "fixtures":
      return "/v1/matches?" + nba + "&date=" + day(profile.date) + "&limit=100&offset=0";
    case "roster": {
      const offset = profile.offset ?? 0;
      if (![0, 50, 100, 150].includes(offset)) throw new Error("Invalid roster page.");
      return "/v1/players?" + nba + "&teamId=" + uuid(profile.teamId) + "&limit=50&offset=" + offset;
    }
    case "profile":
      return "/v1/players/" + uuid(profile.playerId) + "/profile";
    case "history":
      return "/v1/players/" + uuid(profile.playerId) + "/gamelog?season=" + season(profile.season) + "&limit=20&postseason=false";
    case "teamHistory":
      return "/v1/matches?" + nba + "&season=" + season(profile.season) + "&team=" + uuid(profile.teamId) +
        "&type=REG&status=finished&limit=200&offset=0";
    case "box":
      return "/v1/nba/games/" + uuid(profile.matchId) + "/box";
    default:
      throw new Error("Unsupported provider request profile.");
  }
}

const confirmedRateLimits = new WeakMap();
function providerError(code, message, holdMs) {
  const error = Object.assign(new Error(message), { code, holdMs });
  if (code === "resource-exhausted" && Number.isSafeInteger(holdMs) && holdMs >= 60_000) {
    confirmedRateLimits.set(error, holdMs);
  }
  return error;
}

const confirmedRateLimit = error => confirmedRateLimits.get(error);

// The requester implements the fixed, single-attempt contract. Trusted callers
// bind it after durable admission.
function createBigBallsTransport({ offlineFetch, offlineCredential, now = Date.now, datasetKind = "genuine" } = {}) {
  return async function request(profile, acquisitionRef) {
    const path = requestPath(profile);
    if (typeof offlineFetch !== "function" || typeof offlineCredential !== "string" ||
        !offlineCredential || /[\r\n]/.test(offlineCredential)) {
      throw providerError("failed-precondition", "Big Balls networking is disabled.");
    }
    if (!/^[0-9a-f-]{36}$/.test(acquisitionRef)) throw providerError("failed-precondition", "Missing acquisition reservation.");
    const url = origin + path;
    let response, raw;
    try {
      response = await offlineFetch(url, { method: "GET", redirect: "manual",
        headers: { "x-api-key": offlineCredential, "Bbs-Version": version, accept: "application/json" },
        signal: AbortSignal.timeout(4_000) });
      if (response.status === 429) {
        const retry = response.headers.get("retry-after");
        const seconds = /^\d+$/.test(retry ?? "") ? Number(retry) : 0;
        const wait = seconds || Math.ceil((Date.parse(retry) - now()) / 1000) || 60;
        throw providerError("resource-exhausted", "Big Balls rate limit reached.", Math.max(60, wait) * 1000);
      }
      if (response.status !== 200 || response.redirected || (response.url && response.url !== url) ||
          response.headers.get("bbs-version") !== version ||
          !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) throw new Error();
      const chunks = [];
      let size = 0;
      if (Number(response.headers.get("content-length")) > maxBytes || !response.body) throw new Error();
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > maxBytes) throw new Error();
        chunks.push(Buffer.from(chunk));
      }
      raw = Buffer.concat(chunks, size);
      const payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
      if (!payload || payload.error || payload.data == null ||
          (["fixtures", "roster", "history", "teamHistory"].includes(profile.type) && !Array.isArray(payload.data)) ||
          (["profile", "box"].includes(profile.type) && (typeof payload.data !== "object" || Array.isArray(payload.data)))) throw new Error();
    } catch (error) {
      // Only our sanitized rate-limit error can carry a cooldown.
      if (response?.status === 429 && error?.code === "resource-exhausted") throw error;
      throw providerError("unavailable", "Big Balls evidence was unavailable or invalid.");
    } finally {
      response?.body?.destroy?.();
    }
    return { body: raw.toString("base64"), meta: { datasetKind, requestUrl: url, httpStatus: 200,
      sha256: createHash("sha256").update(raw).digest("hex"), retrievedAtUtc: new Date(now()).toISOString(),
      acquisitionRef, providerVersion: version } };
  };
}

module.exports = { createBigBallsTransport, requestPath, confirmedRateLimit };
