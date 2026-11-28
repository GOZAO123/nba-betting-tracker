'use strict';

const {makeOfflineFixedOriginOddsPapiTransport} = require('../manual-odds-fixed-transport.js');
const {makeFixtureBoundCollection} = require('./fixture-bound-collection.cjs');

// Offline-only composition. The caller supplies synthetic HTTP and credential
// adapters explicitly, with no default fetch implementation.
function makeOfflineFixedTransportCollection(config = {}) {
  if (config.enabled !== true) return makeFixtureBoundCollection();
  const {getApiKey, fetchImpl, elapsedNow, makeSignal, ...collection} = config;
  if (typeof getApiKey !== 'function' || typeof fetchImpl !== 'function') {
    throw new TypeError('Missing trusted provider transport dependencies.');
  }
  function transport(getRemainingMs,checkCurrent,claimDispatch) {
    return makeOfflineFixedOriginOddsPapiTransport({getApiKey,fetchImpl,elapsedNow,makeSignal,
      getRemainingMs,checkCurrent,claimDispatch});
  }
  return makeFixtureBoundCollection({
    ...collection,
    fetchCatalogue: (...gates) => transport(...gates).fetchCatalogue(),
    fetchOdds: (...gates) => transport(...gates).fetchOdds()
  });
}

module.exports = {makeOfflineFixedTransportCollection};
