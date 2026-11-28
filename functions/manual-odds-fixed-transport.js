"use strict";

// Update 35.1D9: inert fixed-origin OddsPapi transport contract.
// All HTTP effects and credential access are injected.
const ORIGIN = "https://api.oddspapi.io";
const MARKET_PATH = "/v4/markets";
const LEAGUE_PATH = "/v4/odds-by-tournaments";
const MARKET_LIMIT = 32 * 1024 * 1024;
const LEAGUE_LIMIT = 12 * 1024 * 1024;
const TIMEOUT_MS = 35000;
const SAFE_FAILURE = "Manual OddsPapi transport unavailable; a reserved request may have been consumed.";

const {makeBoundedJsonRequest}=require("./offline-bounded-json-request");

function makeOfflineFixedOriginOddsPapiTransport({
  getApiKey, fetchImpl, makeSignal = ms => AbortSignal.timeout(ms), getRemainingMs
}={}) {
  if ([getApiKey,fetchImpl,makeSignal].some(fn=>typeof fn!=="function") ||
      (getRemainingMs !== undefined && typeof getRemainingMs !== "function"))
    throw new TypeError("Missing trusted provider transport dependencies.");

  const fetchJson=makeBoundedJsonRequest({getApiKey,fetchImpl,makeSignal,getRemainingMs,timeoutMs:TIMEOUT_MS});
  async function request(path,params,limit) {
    try {
      const url=new URL(ORIGIN+path);
      for(const [name,value] of Object.entries(params))url.searchParams.set(name,value);
      return await fetchJson(url,limit);
    } catch (_) {throw new Error(SAFE_FAILURE);}
  }

  return Object.freeze({
    fetchCatalogue:()=>request(MARKET_PATH,{language:"en"},MARKET_LIMIT),
    fetchOdds:()=>request(LEAGUE_PATH,{
      tournamentIds:"132",bookmaker:"betano.pt",language:"en",verbosity:"3"
    },LEAGUE_LIMIT)
  });
}

module.exports={makeOfflineFixedOriginOddsPapiTransport};
