'use strict';

const {signature} = require('../selection.cjs');
const {policy,protectedServices} = require('../persistent-isolation.cjs');
const {CALLERS} = require('../operational-intake.cjs');
const {rebind} = require('./release-fixture.cjs');
const history = require('./synthetic-cutoff.json');
const proof = value => signature(['synthetic evidence',value]);

function applyPolicy(packet, now) {
  const id = packet.approval.installationId;
  const snapshot = {cutoffId:history.event,cutoffDigest:signature(history),approvalId:packet.approval.id,
    installationId:id,secretVersion1:'DISABLED',cloudReplacement:false,oneQuote:false,custody:'DASHBOARD_ONLY',
    inherited:'POSSIBLE',activity:'NO_MATCHING_LOGS_NO_SERIES',drain:'INCONCLUSIVE',reviewDigest:proof('inventory'),
    callers:CALLERS.map(name => ({name,publicGrant:false,invokerCheck:true,evidence:proof(name)})),
    protected:Object.fromEntries(protectedServices.map(name => [name,{baseline:proof(name),observed:proof(name)}]))};
  const quota = {day:new Date(now).toISOString().slice(0,10),period:new Date(now).toISOString().slice(0,7),periodConfirmed:true,invalidKeyMetering:'PROVEN_NO_ACCOUNT_DEBIT',
    externalExposure:'REVIEWED_AND_RECONCILED',reconciliation:proof('day'),meteringEvidence:proof('provider'),
    allowanceDigest:signature(packet.subscription)};
  const observedUsed = 250 - packet.subscription.remaining;
  quota.usage = {day:quota.day,period:quota.period,baselineAt:now-1000,baselineUsed:observedUsed,
    observedAt:now,observedUsed,dayStartUsed:observedUsed,localDebitsBeforeBaseline:0,baselineCarryIn:0,reviewedExternalDebits:0,exposureEvidence:proof('exposure')};
  packet.cutover = {class:'SYNTHETIC_REHEARSAL',policy,history:structuredClone(history),snapshot,quota,
    verifiedAt:now,reconciledThrough:now,dailyCarryIn:0,
    acceptance:{architectureReview:proof('architecture'),ownerAcceptance:proof('acceptance'),binding:''}};
  bind(packet);
  return packet;
}

function bind(p) {
  const c = p.cutover;
  const a = c.acceptance;
  a.binding = signature([c.policy,c.history.event,signature(c.history),c.snapshot,c.verifiedAt,c.quota,
    c.reconciledThrough,c.dailyCarryIn,p.scope,p.subscription,a.architectureReview,a.ownerAcceptance]);
  rebind(p);
}

module.exports = {applyPolicy,bind,proof};
