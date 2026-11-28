"use strict";

// Shared bounded reader for explicit, trusted provider HTTP adapters.
const MAX_CHUNKS=8192;
const JSON_TYPE=/^application\/(?:[a-z0-9.-]+\+)?json(?:\s*;|\s*$)/i;
const ESPN_JSON_TYPE=/^application\/(?:json|[a-z0-9._-]+\+json)(?:\s*;\s*charset=utf-8)?$/i;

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

async function safeJsonStream(response, expectedUrl, limit, signal, strictResponse) {
  let reader;
  let done = false;
  try {
    signal.throwIfAborted();
    // A rejected redirect must not be accepted even if the injected fetch
    // returns an apparently successful response at another URL.
    if (!response || response.ok !== true || response.redirected === true ||
        (strictResponse ? response.redirected !== false || response.url !== expectedUrl :
          response.url !== undefined && response.url !== "" && response.url !== expectedUrl) ||
        !response.body || typeof response.body.getReader !== "function")
      throw new Error("Unsafe provider response.");
    const type = response.headers?.get?.("content-type");
    if (strictResponse ? typeof type !== "string" || !ESPN_JSON_TYPE.test(type) :
        type != null && (typeof type !== "string" || !JSON_TYPE.test(type)))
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

function makeBoundedJsonRequest({
  getApiKey,fetchImpl,makeSignal=ms=>AbortSignal.timeout(ms),getRemainingMs,timeoutMs,strictResponse=false
}={}) {
  if ([fetchImpl,makeSignal].some(fn=>typeof fn!=="function") ||
    (getApiKey!==undefined&&typeof getApiKey!=="function") ||
    (getRemainingMs !== undefined && typeof getRemainingMs !== "function"))
    throw new TypeError("Missing trusted provider transport dependencies.");

  function timeoutForWindow() {
    if (getRemainingMs === undefined) return timeoutMs;
    const remaining = getRemainingMs();
    if (!Number.isSafeInteger(remaining) || remaining <= 0)
    throw new Error("Provider request window closed.");
    return Math.min(timeoutMs, remaining);
  }

  return async function request(url,limit) {
    const initialSignal = makeSignal(timeoutForWindow());
    if (!(initialSignal instanceof AbortSignal))
      throw new Error("Invalid transport cancellation signal.");
    // Credential lookup is deferred until a permitted invocation and shares
    // the request's time budget.
    if (getApiKey!==undefined) {
      const key=await untilAbort(initialSignal,()=>{
        timeoutForWindow();
        return getApiKey();
      });
      if(typeof key!=="string"||!key||key.length>256||/[\u0000-\u001f\u007f-\u009f]/.test(key))
        throw Error("Missing protected provider credential.");
      url.searchParams.set("apiKey",key);
    }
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
    const payload = await safeJsonStream(response, target, limit, signal, strictResponse);
    timeoutForWindow();
    return payload;
  };
}

module.exports={makeBoundedJsonRequest};
