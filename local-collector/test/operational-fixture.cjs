'use strict';

const {randomUUID} = require('node:crypto');
const {EventEmitter} = require('node:events');
const {Readable} = require('node:stream');
const {canonical, sha} = require('../format.cjs');
const {signature} = require('../selection.cjs');
const {syntheticFixture} = require('../fixture.cjs');
const {CALLERS} = require('../operational-intake.cjs');

const classification = 'SYNTHETIC_REHEARSAL';
const h = 'a'.repeat(64);

function packetFor(mode, now, installationId, carryIn = 0) {
  const fixture = syntheticFixture(mode, now);
  const {scope, receipt, mapping, boundBytes} = fixture;
  function source(type, capturedAt, reference, bytes) {
    const raw = bytes.toString('utf8');
    return {class: classification, type, capturedAt, reference, digest: sha(Buffer.from(raw)), raw};
  }
  const prior = Date.parse(receipt.quote.capturedAt);
  const odds = Buffer.from(fixture.response('odds').body.toString().replace('"price":1.8750','"price":1.85'));
  const playerSources = {
    catalogue: source('ODDSPAPI_CATALOGUE', prior, 'synthetic-catalogue', fixture.response('catalogue').body),
    odds: source('ODDSPAPI_ODDS', prior, receipt.quote.sourceReference, odds),
    roster: source('ESPN_ROSTER', prior, receipt.record.espn.reference, Buffer.from(canonical(receipt.roster)))
  };
  const bound = boundBytes ? {
    fixtures: source('ODDSPAPI_FIXTURES', boundBytes.capturedAt, 'synthetic-fixtures-source', boundBytes.fixtures),
    scoreboard: source('ESPN_SCOREBOARD', boundBytes.capturedAt, 'synthetic-scoreboard-source', boundBytes.scoreboard)
  } : null;
  const subscription = {class: classification, tier: 'FREE', checkedAt: now, renewalAt: now + 86400000,
    remaining: 250, profiles: mode === 'fresh' ? ['fixtures','catalogue','odds'] : ['catalogue','odds'],
    bookmaker: 'betano.pt', sport:'NBA', tournament:132, pregameProps:true,
    metering:'ONE_PER_PROVIDER_PROFILE', evidenceDigest:h};
  const cutover = {class: classification, verifiedAt: now, cutoffAt: now - 10000,
    reconciledThrough: now - 1000, oldKeyInvalidated:true, exclusiveLocal:true,
    utcDay:new Date(now).toISOString().slice(0,10), dailyCarryIn:carryIn,
    reconciliationDigest:h, providerCutoffDigest:h,
    callers:CALLERS.map(caller => ({caller, excludedAt:now - 9000,drainedAt:now - 5000,evidenceDigest:h}))};
  const approval = {class:classification,id:randomUUID(),scopeDigest:'',supportDigest:'',installationId,
    issuedAt:scope.approvedAt,expiresAt:scope.expiry,estimateRequired:false,
    espnApproved:mode === 'fresh',providerMax:mode === 'fresh' ? 3 : 2,espnMax:mode === 'fresh' ? 1 : 0};
  const packet = {schema:1,class:classification,scope,mapping,receipt,playerSources,bound,subscription,cutover,approval};
  refreshHashes(packet);
  return {packet, fixture};
}

function refreshHashes(packet) {
  packet.approval.scopeDigest = signature(packet.scope);
  packet.approval.supportDigest = signature([packet.mapping,packet.receipt,packet.playerSources,
    packet.bound,packet.subscription,packet.cutover]);
}

function injectedRequest(fixture, {onRequest, hold, body} = {}) {
  return (profile, start, options, receive) => {
    onRequest?.(profile, options);
    const request = new EventEmitter();
    request.destroy = () => request.emit('close');
    request.end = () => {
      if (hold?.(profile)) return;
      const result = fixture.response(profile);
      const chunks = body ? body(profile, result.body) : result.body;
      queueMicrotask(() => receive(Object.assign(Readable.from([chunks]), {
        statusCode:result.status, complete:true, headers:{'content-type':result.type}
      })));
    };
    return request;
  };
}

module.exports = {packetFor, refreshHashes, injectedRequest};
