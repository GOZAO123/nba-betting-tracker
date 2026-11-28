"use strict";

// Disconnected, fixed-origin one-request transport. The caller supplies
// authority, the shared reservation, and the HTTP and credential adapters.
const {makeBoundedJsonRequest}=require("./offline-bounded-json-request");
const ENDPOINT="https://api.oddspapi.io/v4/fixtures";
const LIMIT=4*1024*1024;
const SAFE_ERROR="Manual fixture transport unavailable; one reserved request may have been consumed.";

function makeOfflineFixedFixturesTransport({getApiKey,fetchImpl,makeSignal,getRemainingMs}={}) {
  if(typeof getApiKey!=="function"||typeof fetchImpl!=="function"||
     (makeSignal!==undefined&&typeof makeSignal!=="function"))
    throw new TypeError("Missing trusted fixture transport dependencies.");
  const request=makeBoundedJsonRequest({
    getApiKey,fetchImpl,makeSignal,getRemainingMs,timeoutMs:35000
  });

  async function fetchFixtures() {
    try {
      const url=new URL(ENDPOINT);
      for(const [key,value] of Object.entries({
        sportId:"11",tournamentId:"132",language:"en",statusId:"0",
        hasOdds:"true",bookmakers:"betano.pt"
      }))url.searchParams.set(key,value);
      const payload=await request(url,LIMIT);
      if(!Array.isArray(payload)||payload.length>250)throw Error("Invalid fixture envelope.");
      return payload;
    }catch(_){throw new Error(SAFE_ERROR);}
  }
  return Object.freeze({fetchFixtures});
}

module.exports={makeOfflineFixedFixturesTransport};
