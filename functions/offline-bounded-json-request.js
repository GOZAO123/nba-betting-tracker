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

async function safeJsonStream(response, expectedUrl, limit, signal, strictResponse, checkDeadline) {
  let reader;
  let done = false;
  try {
    signal.throwIfAborted();
    // A rejected redirect must not be accepted even if the injected fetch
    // returns an apparently successful response at another URL.
    if (!response || response.ok !== true || response.redirected === true ||
        (response.status!==undefined&&(!Number.isInteger(response.status)||response.status<200||response.status>=300)) ||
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
      checkDeadline();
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
    checkDeadline();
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
  getApiKey,fetchImpl,makeSignal=ms=>AbortSignal.timeout(ms),getRemainingMs,timeoutMs,strictResponse=false,
  elapsedNow=()=>performance.now(),validateTarget,claimDispatch,checkCurrent
}={}) {
  if ([fetchImpl,makeSignal,elapsedNow].some(fn=>typeof fn!=="function") ||
    [validateTarget,claimDispatch,checkCurrent].some(fn=>fn!==undefined&&typeof fn!=="function") ||
    !Number.isSafeInteger(timeoutMs)||timeoutMs<=0||
    (getApiKey!==undefined&&typeof getApiKey!=="function") ||
    (getRemainingMs !== undefined && typeof getRemainingMs !== "function"))
    throw new TypeError("Missing trusted provider transport dependencies.");

  function timeoutForWindow(elapsed){
    const remaining=getRemainingMs===undefined?elapsed:getRemainingMs();
    if(!Number.isSafeInteger(remaining)||remaining<=0||!Number.isSafeInteger(elapsed)||elapsed<=0)
      throw new Error("Provider request window closed.");
    return Math.min(remaining,elapsed);
  }

  return async function request(url,limit) {
    const raw=typeof url==="string"?url:url.href;
    if(validateTarget&&!validateTarget(raw))throw Error("Unapproved provider destination.");
    const targetUrl=new URL(raw);
    const started=elapsedNow();
    let last=started;
    function checkDeadline(){
      const elapsed=elapsedNow();
      if(!Number.isFinite(started)||!Number.isFinite(elapsed)||elapsed<last)
        throw Error("Invalid elapsed transport clock.");
      last=elapsed;
      return timeoutForWindow(Math.ceil(timeoutMs-(elapsed-started)));
    }
    const controller=claimDispatch||checkCurrent?new AbortController():null;
    const timer=makeSignal(timeoutForWindow(timeoutMs));
    const initialSignal=controller&&timer instanceof AbortSignal?AbortSignal.any([timer,controller.signal]):timer;
    if (!(initialSignal instanceof AbortSignal))
      throw new Error("Invalid transport cancellation signal.");
    // Credential lookup is deferred until a permitted invocation and shares
    // the request's time budget.
    try {
      initialSignal.throwIfAborted();
      checkDeadline();
      if(claimDispatch)claimDispatch();
      async function gated(signal,action){
        if(checkCurrent)await checkCurrent();
        checkDeadline();
        signal.throwIfAborted();
        return action();
      }
      if (getApiKey!==undefined) {
        const key=await untilAbort(initialSignal,()=>gated(initialSignal,getApiKey));
        if(typeof key!=="string"||!key||key.length>256||/[\u0000-\u001f\u007f-\u009f]/.test(key))
          throw Error("Missing protected provider credential.");
        targetUrl.searchParams.set("apiKey",key);
      }
      const target = targetUrl.toString();
      // Keep the original timer and tighten it to the remaining authorization
      // window in case the trusted wall clock advanced during preparation.
      const signal = getRemainingMs === undefined ? initialSignal : AbortSignal.any([
        initialSignal, AbortSignal.timeout(checkDeadline())
      ]);
      const options = Object.freeze({
        method:"GET",redirect:"error",cache:"no-store",credentials:"omit",
        headers:Object.freeze({Accept:"application/json"}),
        signal
      });
      const response = await untilAbort(signal, async () => {
        const incoming=await gated(signal,()=>fetchImpl(target,options));
        if (signal.aborted) {
          discard(() => incoming?.body?.cancel());
          signal.throwIfAborted();
        }
        return incoming;
      });
      const payload=await safeJsonStream(response,target,limit,signal,strictResponse,checkDeadline);
      checkDeadline();
      return payload;
    }catch(error){
      controller?.abort();
      throw error;
    }
  };
}

module.exports={makeBoundedJsonRequest};
