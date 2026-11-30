'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {signature} = require('../selection.cjs');
const {randomUUID} = require('node:crypto');
const {verifyOperationalIntake} = require('../operational-intake.cjs');
const {verifyAcquisition} = require('../source-acquisition.cjs');
const {requireOperationalRelease} = require('../release-fence.cjs');
const {packetFor} = require('./operational-fixture.cjs');
const {acquisitionPacket,rebind} = require('./release-fixture.cjs');
const {applyPolicy,bind,proof} = require('./isolation-fixture.cjs');
const now = Date.parse('2026-12-01T12:00:00Z');
function packetForPolicy(source) {
  const id = randomUUID();
  const {packet} = source ? acquisitionPacket(now,id) : packetFor('bound',now,id);
  packet.subscription.remaining = 224;
  return applyPolicy(packet,now);
}
for (const [purpose,source,verify] of [['source',true,verifyAcquisition],['observation',false,verifyOperationalIntake]]) {
  test(purpose+' accepts an independently pinned historical interval older than 24 hours', () => {
    const p = packetForPolicy(source);
    assert.ok(p.cutover.history.earliest < p.cutover.history.latest);
    assert.ok(now-p.cutover.history.latest > 86400000);
    assert.equal(verify(p,true,now).limits.carryIn,0);
    assert.throws(() => verify(p,false,now),/INTAKE_CLASSIFICATION/);
    assert.throws(requireOperationalRelease,/GENUINE_DISPATCH_RELEASE_BLOCKED/);
  });
  for (const [name,change] of [
    ['expired snapshot',c=>c.verifiedAt-=900000],['future cutoff',c=>c.history.latest=now+1],
    ['fabricated exact instant',c=>c.history.earliest=c.history.latest],['changed proof',c=>c.history.providerDigest=proof('other')],
    ['substituted cutoff',c=>c.snapshot.cutoffId=randomUUID()],['replayed snapshot',c=>c.snapshot.approvalId=randomUUID()],
    ['missing caller',c=>c.snapshot.callers.pop()],['duplicate caller',c=>c.snapshot.callers[0]=c.snapshot.callers[1]],
    ['public grant',c=>c.snapshot.callers[0].publicGrant=true],['invoker bypass',c=>c.snapshot.callers[0].invokerCheck=false],
    ['cloud secret enabled',c=>c.snapshot.secretVersion1='ENABLED'],['cloud key',c=>c.snapshot.cloudReplacement=true],
    ['unknown custody',c=>c.snapshot.custody='UNKNOWN'],['cloud gate enabled',c=>c.snapshot.oneQuote=true],
    ['changed protected configuration',c=>c.snapshot.protected.ledgerSettleProspective.observed=proof('changed')],
    ['missing architecture acceptance',c=>c.acceptance.architectureReview=''],['missing owner acceptance',c=>c.acceptance.ownerAcceptance=''],
    ['unknown metering',c=>c.quota.invalidKeyMetering='UNKNOWN'],['unbounded exposure',c=>c.quota.externalExposure='UNKNOWN'],
    ['missing day evidence',c=>c.quota.reconciliation=''],['prior UTC day',c=>c.reconciledThrough-=86400000],
    ['missing usage',c=>delete c.quota.usage],
    ['unexplained increase',c=>c.quota.usage.baselineUsed--],
    ['contradictory remaining',c=>{c.quota.usage.baselineUsed++; c.quota.usage.observedUsed++;}],
    ['missing day-opening usage',c=>delete c.quota.usage.dayStartUsed],
    ['carry-in greater than monthly usage',c=>{
      Object.assign(c.quota.usage,{dayStartUsed:0,baselineUsed:1,baselineCarryIn:2});
      c.dailyCarryIn=2;
    }],
    ['contradictory carry-in',c=>c.quota.usage.baselineCarryIn++],
    ['stale usage baseline',c=>c.quota.usage.baselineAt=now-900000],
    ['wrong usage day',c=>c.quota.usage.day='2026-11-30'],
    ['wrong usage period',c=>c.quota.usage.period='2026-11'],
    ['legacy exposure assertion',c=>c.quota.externalExposure='PROVEN_ZERO_FUTURE_DEBIT'],
    ['daily carry-in above cap',c=>c.dailyCarryIn=7],
    ['unconfirmed month',c=>c.quota.periodConfirmed=false],['ambiguous policy',c=>c.policy='override'],
    ['unsupported drain claim',c=>c.snapshot.drain='PROVEN']
  ]) {
    test(purpose+' denies '+name+' even after rehash',() => {
      const p = packetForPolicy(source);
      change(p.cutover);
      bind(p);
      assert.throws(() => verify(p,true,now),/ISOLATION_|HISTORICAL_CUTOFF_|EXTERNAL_QUOTA_/);
    });
  }
  test(purpose+' accepts zero usage at confirmed UTC renewal', () => {
    const p = packetForPolicy(source);
    p.subscription.remaining = 250;
    p.cutover.quota.allowanceDigest = signature(p.subscription);
    Object.assign(p.cutover.quota.usage,{dayStartUsed:0,baselineUsed:0,observedUsed:0});
    bind(p);
    assert.equal(verify(p,true,now).limits.carryIn,0);
  });
  test(purpose+' accepts a reviewed increase and charges it to daily carry-in', () => {
    const p = packetForPolicy(source);
    p.cutover.quota.usage.baselineUsed--;
    p.cutover.quota.usage.dayStartUsed--;
    p.cutover.quota.usage.reviewedExternalDebits = 1;
    p.cutover.dailyCarryIn = 1;
    bind(p);
    assert.equal(verify(p,true,now).limits.carryIn,1);
  });
  test(purpose+' rejects low headroom and missing or invalid owner authorization', () => {
    const p = packetForPolicy(source);
    p.subscription.remaining = 0;
    p.cutover.quota.allowanceDigest = signature(p.subscription);
    p.cutover.quota.usage.dayStartUsed = p.cutover.quota.usage.baselineUsed = p.cutover.quota.usage.observedUsed = 250;
    bind(p);
    assert.throws(()=>verify(p,true,now),/ENTITLEMENT_OR_HEADROOM_UNKNOWN/);
    const approved = packetForPolicy(source);
    delete approved.approval.supportDigest;
    assert.throws(()=>verify(approved,true,now),/OWNER_APPROVAL_MISMATCH/);
  });
  test(purpose+' rejects substituted acceptance or evidence after approval',() => {
    const p = packetForPolicy(source);
    p.cutover.acceptance.binding = proof('other');
    rebind(p);
    assert.throws(()=>verify(p,true,now),/ISOLATION_ACCEPTANCE_INVALID/);
    bind(p);
    p.approval.supportDigest = proof('another policy');
    assert.throws(()=>verify(p,true,now),/OWNER_APPROVAL_MISMATCH/);
  });
}
