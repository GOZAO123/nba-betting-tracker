'use strict';

const {makeOfflineFixedOriginOddsPapiTransport} = require('../manual-odds-fixed-transport.js');
const {makeFixtureBoundCollection} = require('./fixture-bound-collection.cjs');

// Offline-only composition. The caller supplies synthetic HTTP and credential
// adapters explicitly, with no default fetch implementation.
function makeOfflineFixedTransportCollection(config = {}) {
  if (config.enabled !== true) return makeFixtureBoundCollection();
  const {getApiKey, fetchImpl, ...collection} = config;
  if (typeof getApiKey !== 'function' || typeof fetchImpl !== 'function') {
    throw new TypeError('Missing trusted provider transport dependencies.');
  }
  function transport(getRemainingMs, checkCurrent) {
    return makeOfflineFixedOriginOddsPapiTransport({
      getRemainingMs,
      getApiKey:checkCurrent?async()=>{await checkCurrent();return getApiKey();}:getApiKey,
      fetchImpl:checkCurrent?async(target,options)=>{
        await checkCurrent();
        if(options.signal?.aborted)throw Error('Request window closed');
        return fetchImpl(target,options);
      }:fetchImpl
    });
  }
  return makeFixtureBoundCollection({
    ...collection,
    fetchCatalogue: (getRemainingMs,checkCurrent) => transport(getRemainingMs,checkCurrent).fetchCatalogue(),
    fetchOdds: (getRemainingMs,checkCurrent) => transport(getRemainingMs,checkCurrent).fetchOdds()
  });
}

module.exports = {makeOfflineFixedTransportCollection};
