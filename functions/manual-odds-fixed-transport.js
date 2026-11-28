"use strict";

// Update 35.1D9: inert fixed-origin OddsPapi transport contract.
// All HTTP effects and credential access are injected.
const ORIGIN = "https://api.oddspapi.io";
const MARKET_PATH = "/v4/markets";
const LEAGUE_PATH = "/v4/odds-by-tournaments";
const MARKET_LIMIT = 32 * 1024 * 1024;
const LEAGUE_LIMIT = 12 * 1024 * 1024;
const MAX_CHUNKS = 8192;
const TIMEOUT_MS = 35000;
const SAFE_FAILURE = "Manual OddsPapi transport unavailable; a reserved request may have been consumed.";

function untilAbort(signal, start) {
  signal.throwIfAborted();
  let onAbort;
  return new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, {once:true});
    Promise.resolve(start()).then(resolve, reject);
  }).finally(() => signal.removeEventListener("abort", onAbort));
}

function discard(start) {
  try { void Promise.resolve(start()).catch(() => {}); } catch (_) { /* best effort */ }
}

async function safeJsonStream(response, expectedUrl, limit, signal) {
  let reader;
  let done = false;
  try {
    signal.throwIfAborted();
    // A rejected redirect must not be accepted even if the injected fetch
    // returns an apparently successful response at another URL.
    if (!response || response.ok !== true || response.redirected === true ||
        (response.url !== undefined && response.url !== "" && response.url !== expectedUrl) ||
        !response.body || typeof response.body.getReader !== "function")
      throw new Error("Unsafe provider response.");
    const type = response.headers?.get?.("content-type");
    if (type != null && (typeof type !== "string" || !/^application\/(?:[a-z0-9.-]+\+)?json(?:\s*;|\s*$)/i.test(type)))
      throw new Error("Unexpected response content type.");
    const length = response.headers?.get?.("content-length");
    if (length != null && (typeof length !== "string" || !/^\d+$/.test(length) || Number(length) > limit))
      throw new Error("Invalid provider response length.");

    reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", {fatal:true});
    let bytes = 0, chunks = 0, text = "";
    while (!done) {
      if (++chunks > MAX_CHUNKS) throw new Error("Provider response chunk limit.");
      const item = await untilAbort(signal, () => reader.read());
      if (!item || typeof item.done !== "boolean")
        throw new Error("Invalid response stream.");
      if (item.done) { done = true; break; }
      const value = item.value;
      if (!(value instanceof Uint8Array) || value.byteLength < 1)
        throw new Error("Invalid streamed bytes.");
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Provider response byte limit.");
      text += decoder.decode(value, {stream:true});
    }
    signal.throwIfAborted();
    text += decoder.decode();
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object")
      throw new Error("Invalid provider payload.");
    return parsed;
  } finally {
    // A hostile or broken stream may never acknowledge cancellation.
    if (!done) discard(() => reader ? reader.cancel() : response?.body?.cancel());
    if (reader) {
      try { reader.releaseLock(); } catch (_) { /* best effort */ }
    }
  }
}

function makeOfflineFixedOriginOddsPapiTransport({
  getApiKey, fetchImpl, makeSignal = ms => AbortSignal.timeout(ms), getRemainingMs
}={}) {
  if ([getApiKey,fetchImpl,makeSignal].some(fn=>typeof fn!=="function") ||
      (getRemainingMs !== undefined && typeof getRemainingMs !== "function"))
    throw new TypeError("Missing trusted provider transport dependencies.");

  function timeoutForWindow() {
    if (getRemainingMs === undefined) return TIMEOUT_MS;
    const remaining = getRemainingMs();
    if (!Number.isSafeInteger(remaining) || remaining <= 0)
      throw new Error("Provider request window closed.");
    return Math.min(TIMEOUT_MS, remaining);
  }

  async function request(path, params, limit) {
    try {
      const initialSignal = makeSignal(timeoutForWindow());
      if (!(initialSignal instanceof AbortSignal))
        throw new Error("Invalid transport cancellation signal.");
      // Credential lookup is deferred until a permitted invocation and shares
      // the request's time budget.
      const key = await untilAbort(initialSignal, () => {
        timeoutForWindow();
        return getApiKey();
      });
      if (typeof key !== "string" || !key ||
          key.length > 256 || /[\u0000-\u001f\u007f-\u009f]/.test(key))
        throw new Error("Missing protected provider credential.");
      const url = new URL(ORIGIN + path);
      for (const [name,value] of Object.entries(params))
        url.searchParams.set(name,value);
      url.searchParams.set("apiKey",key);
      const target = url.toString();
      // Keep the original timer and tighten it to the remaining authorization
      // window in case the trusted wall clock advanced during preparation.
      const signal = getRemainingMs === undefined ? initialSignal : AbortSignal.any([
        initialSignal, AbortSignal.timeout(timeoutForWindow())
      ]);
      const options = Object.freeze({
        method:"GET",redirect:"error",cache:"no-store",credentials:"omit",
        headers:Object.freeze({Accept:"application/json"}),
        signal
      });
      const response = await untilAbort(signal, async () => {
        timeoutForWindow();
        signal.throwIfAborted();
        const incoming = await fetchImpl(target, options);
        if (signal.aborted) {
          discard(() => incoming?.body?.cancel());
          signal.throwIfAborted();
        }
        return incoming;
      });
      const payload = await safeJsonStream(response, target, limit, signal);
      timeoutForWindow();
      return payload;
    } catch (_) {
      // Never echo the credential, destination query, or raw provider errors.
      throw new Error(SAFE_FAILURE);
    }
  }

  return Object.freeze({
    fetchCatalogue:()=>request(MARKET_PATH,{language:"en"},MARKET_LIMIT),
    fetchOdds:()=>request(LEAGUE_PATH,{
      tournamentIds:"132",bookmaker:"betano.pt",language:"en",verbosity:"3"
    },LEAGUE_LIMIT)
  });
}

module.exports={makeOfflineFixedOriginOddsPapiTransport};
