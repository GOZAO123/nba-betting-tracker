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
  function transport(getRemainingMs) {
    return makeOfflineFixedOriginOddsPapiTransport({getApiKey, fetchImpl, getRemainingMs});
  }
  return makeFixtureBoundCollection({
    ...collection,
    fetchCatalogue: getRemainingMs => transport(getRemainingMs).fetchCatalogue(),
    fetchOdds: getRemainingMs => transport(getRemainingMs).fetchOdds()
  });
}

module.exports = {makeOfflineFixedTransportCollection};
