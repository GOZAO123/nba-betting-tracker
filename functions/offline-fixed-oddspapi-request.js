"use strict";

// Fixed profiles for the three existing offline provider endpoints. Only
// provider credentials are appended by the bounded reader, after authorization.
const {makeBoundedJsonRequest}=require("./offline-bounded-json-request");
const ORIGIN="https://api.oddspapi.io";
const profiles=new Map([
  ["catalogue",[ORIGIN+"/v4/markets?language=en",32*1024*1024]],
  ["odds",[ORIGIN+"/v4/odds-by-tournaments?tournamentIds=132&bookmaker=betano.pt&language=en&verbosity=3",12*1024*1024]],
  ["fixtures",[ORIGIN+"/v4/fixtures?sportId=11&tournamentId=132&language=en&statusId=0&hasOdds=true&bookmakers=betano.pt",4*1024*1024]]
]);

function isFixedOddsPapiTarget(profile,target){
  return typeof target==="string"&&profiles.get(profile)?.[0]===target;
}

function makeFixedOddsPapiRequest(profile,{getApiKey,fetchImpl,makeSignal,getRemainingMs,
  elapsedNow,claimDispatch,checkCurrent}={}){
  const recipe=profiles.get(profile);
  if(!recipe||typeof getApiKey!=="function")throw TypeError("Missing trusted provider transport dependencies.");
  const request=makeBoundedJsonRequest({
    getApiKey,fetchImpl,makeSignal,getRemainingMs,elapsedNow,claimDispatch,checkCurrent,timeoutMs:35000,
    validateTarget:target=>isFixedOddsPapiTarget(profile,target)
  });
  return ()=>request(...recipe);
}

module.exports={isFixedOddsPapiTarget,makeFixedOddsPapiRequest};
