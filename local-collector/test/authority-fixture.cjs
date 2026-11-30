'use strict';
const {sha} = require('../format.cjs');
const {signature} = require('../selection.cjs');
const {subjects} = require('../evidence-authority.cjs');
const {applyPolicy,bind} = require('./isolation-fixture.cjs');
const {acquisitionPacket,instant} = require('./release-fixture.cjs');
const {packetFor} = require('./operational-fixture.cjs');
function bootstrapPacket(id) {
  const {packet,fixture}=acquisitionPacket(instant,id,true);
  const {fixtureId,participants,marketId,providerPlayerId,catalogueDigest,...target}=packet.scope;
  packet.scope={...target,mode:'bootstrap',eventId:'201',espnTeams:['601','602'],teamNames:['Synthetic North','Synthetic South'],
    espnAthleteId:'701',playerTeam:'601',bookmaker:'betano.pt'};
  packet.subscription.profiles=['fixtures','catalogue','odds'];
  Object.assign(packet.approval,{purpose:'BOOTSTRAP',providerMax:3});
  return {packet,fixture};
}
function provision(p,release='a'.repeat(40),historyFields={}, version=1, carryIn=0, localDebits=0) {
  p.subscription.remaining = Math.min(p.subscription.remaining,250-carryIn-localDebits);
  applyPolicy(p,instant);
  const c=p.cutover;
  const demo=packetFor('bound',instant,p.approval.installationId);
  const files=Object.fromEntries(subjects.map(s=>[s,Buffer.from('synthetic reviewed '+s)]));
  files.scoreboard=demo.fixture.response('scoreboard').body;
  files.roster=Buffer.from(JSON.stringify(demo.packet.receipt.roster));
  c.dailyCarryIn=carryIn;
  const usage=c.quota.usage;
  usage.baselineCarryIn=carryIn;
  usage.localDebitsBeforeBaseline=localDebits;
  usage.dayStartUsed=usage.baselineUsed-carryIn-localDebits;
  const {day,period,baselineAt,observedAt,reviewedExternalDebits}=usage;
  files.externalExposure=Buffer.from(JSON.stringify({day,period,baselineAt,observedAt,
    baselineCarryIn:carryIn,localDebitsBeforeBaseline:localDebits,reviewedExternalDebits}));
  c.quota.usage.exposureEvidence=sha(files.externalExposure);
  files.carryIn=Buffer.from(JSON.stringify(c.quota.usage));
  files.allowance=Buffer.from(JSON.stringify({period,dayStartAt:Date.parse(day+'T00:00:00.000Z'),
    dayStartUsed:usage.dayStartUsed,checkedAt:p.subscription.checkedAt,
    renewalAt:p.subscription.renewalAt,used:c.quota.usage.observedUsed,remaining:p.subscription.remaining}));
  const sources=Object.fromEntries(subjects.map(s=>[s,{origin:'synthetic-review/'+s,reviewedAt:instant,digest:sha(files[s])}]));
  c.history.providerDigest=sources.cutoff.digest;
  Object.assign(c.history,historyFields);
  c.snapshot.cutoffId=c.history.event;
  c.snapshot.cutoffDigest=signature(c.history);
  c.snapshot.reviewDigest=sources.isolation.digest;
  c.quota.meteringEvidence=sources.metering.digest;
  c.quota.reconciliation=sources.carryIn.digest;
  p.subscription.evidenceDigest=sources.allowance.digest;
  c.quota.allowanceDigest=signature(p.subscription);
  c.acceptance.architectureReview=sources.architecture.digest;
  c.acceptance.ownerAcceptance=sources.owner.digest;
  bind(p);
  if (version === 2) for (const [name,e] of Object.entries(sources)) {
    e.capturedAt = name === 'cutoff' ? c.history.latest : instant;
  }
  const manifest={version,namespace:p.class,release,installation:p.approval.installationId,operation:p.approval.id,
    packet:signature(p),expires:p.scope.expiry,sources,cutoff:signature(c.history)};
  const pin=signature(manifest);
  return {release,current:()=>({pin,manifest,files})};
}
module.exports={bootstrapPacket,provision};
