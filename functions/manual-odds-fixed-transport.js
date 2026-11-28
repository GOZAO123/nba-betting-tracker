"use strict";

// Update 35.1D9: fixed-origin, side-effect-injected OddsPapi transport.
const {makeFixedOddsPapiRequest}=require("./offline-fixed-oddspapi-request");
const SAFE_FAILURE="Manual OddsPapi transport unavailable; a reserved request may have been consumed.";

function makeOfflineFixedOriginOddsPapiTransport(options={}){
  function request(profile){
    const run=makeFixedOddsPapiRequest(profile,options);
    return async()=>{
      try{return await run();}
      catch(_){throw Error(SAFE_FAILURE);}
    };
  }
  return Object.freeze({fetchCatalogue:request("catalogue"),fetchOdds:request("odds")});
}

module.exports={makeOfflineFixedOriginOddsPapiTransport};
