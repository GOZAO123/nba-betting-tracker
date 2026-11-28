"use strict";

// Disconnected fixed-origin one-request fixture acquisition.
const {makeFixedOddsPapiRequest}=require("./offline-fixed-oddspapi-request");
const SAFE_ERROR="Manual fixture transport unavailable; one reserved request may have been consumed.";

function makeOfflineFixedFixturesTransport(options={}){
  let request;
  try{request=makeFixedOddsPapiRequest("fixtures",options);}
  catch(_){throw TypeError("Missing trusted fixture transport dependencies.");}
  async function fetchFixtures(){
    try{
      const payload=await request();
      if(!Array.isArray(payload)||payload.length>250)throw Error("Invalid fixture envelope.");
      return payload;
    }catch(_){throw Error(SAFE_ERROR);}
  }
  return Object.freeze({fetchFixtures});
}
module.exports={makeOfflineFixedFixturesTransport};
