'use strict';

const {randomUUID,randomBytes} = require('node:crypto');
const {sha,parse} = require('../format.cjs');
const {signature} = require('../selection.cjs');
const {packetFor,injectedRequest} = require('./operational-fixture.cjs');
const {freezeUnreviewedProviderPlayerPair} = require('../reviewed/provider-player-quote-snapshot');

const fake = () => Buffer.from(randomBytes(24).toString('hex'));
const label = 'SYNTHETIC_REHEARSAL';
const instant = Date.parse('2026-11-29T12:00:00Z');
const confirmation = (packet,purpose) => 'ARM ' + purpose + ' ' + packet.approval.scopeDigest;
function rebind(packet) {
  packet.approval.scopeDigest = signature(packet.scope);
  const supporting = ['SOURCE_ACQUISITION','BOOTSTRAP'].includes(packet.approval.purpose) ?
    [packet.catalogue,packet.subscription,packet.cutover] : [packet.mapping,packet.receipt,packet.playerSources,
      packet.bound,packet.subscription,packet.cutover];
  packet.approval.supportDigest = signature(supporting);
}
function acquisitionPacket(now,id,includeCatalogue=false,carryIn=0) {
  const {packet: base,fixture} = packetFor('bound',now,id,carryIn);
  const prior = base.playerSources.catalogue;
  const approved = base.scope;
  const scope = {synthetic:true, mode:includeCatalogue?'source-catalogue-odds':'source-odds',
    approvedAt:now,expiry:approved.expiry,start:approved.start,espnApproval:false,
    fixtureId:approved.fixtureId,participants:approved.participants,marketId:approved.marketId,
    family:approved.family,period:approved.period,line:approved.line,side:approved.side,
    playerName:'Synthetic Player',providerPlayerId:null,catalogueDigest:includeCatalogue?null:prior.digest};
  const subscription = {...base.subscription, profiles:includeCatalogue?['catalogue','odds']:['odds']};
  const approval = {class:label,id:randomUUID(),installationId:id,scopeDigest:'',supportDigest:'',issuedAt:now,
    expiresAt:scope.expiry,providerMax:subscription.profiles.length,espnMax:0,purpose:'SOURCE_ACQUISITION'};
  const packet={schema:1,class:label,scope,catalogue:includeCatalogue?null:prior,subscription,cutover:base.cutover,approval};
  rebind(packet);
  return {packet,fixture};
}

// A test-only stand-in for separately reviewing the exact source/ESPN identity.
// Production has no such automatic promotion path.
function independentlyReviewedDemo(now,id,state,pinnedCatalogue,carryIn=0,mode='bound') {
  const {packet,fixture} = packetFor(mode,now,id,carryIn);
  const saved = state.read().rows.sourceArtifacts.map(row=>JSON.parse(row.body));
  const odds = saved.find(row=>row.profile==='odds');
  const catalogue = saved.find(row=>row.profile==='catalogue');
  const prior = catalogue ? {class:label,type:'ODDSPAPI_CATALOGUE',reference:'synthetic-acquired-catalogue',
    capturedAt:catalogue.capturedAt,digest:catalogue.digest,raw:catalogue.raw} : pinnedCatalogue;
  const parseSource = raw => parse(Buffer.from(raw),32<<20).data;
  const quote = freezeUnreviewedProviderPlayerPair({
    fixtureId:packet.scope.fixtureId,marketId:packet.scope.marketId,providerPlayerId:odds.candidate.providerPlayerId,
    catalogue:parseSource(prior.raw),leagueOdds:parseSource(odds.raw),now,
    capturedAt:new Date(odds.capturedAt).toISOString(),snapshotReference:odds.candidate.sourceReference
  });
  packet.playerSources.catalogue=prior;
  packet.playerSources.odds={class:label,type:'ODDSPAPI_ODDS',reference:quote.sourceReference,
    capturedAt:odds.capturedAt,digest:odds.digest,raw:odds.raw};
  packet.receipt.quote=quote;
  packet.receipt.record.provider.quoteDigest=quote.digest;
  packet.receipt.record.provider.sourceReference=quote.sourceReference;
  packet.receipt.record.reviewedAt=new Date(now).toISOString();
  packet.receipt.sourceDigests.priorCatalogue=prior.digest;
  packet.receipt.sourceDigests.priorOdds=odds.digest;
  packet.scope.playerReceiptDigest=signature(packet.receipt);
  rebind(packet);
  return {packet,fixture};
}
function deps(fixture,extra={}) {
  return {now:()=>instant, readHidden:fake, request:injectedRequest(fixture,extra)};
}
module.exports={fake,instant,confirmation,acquisitionPacket,independentlyReviewedDemo,rebind,deps,sha};
