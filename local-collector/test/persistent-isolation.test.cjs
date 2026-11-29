'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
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
  return applyPolicy((source ? acquisitionPacket(now,id) : packetFor('bound',now,id)).packet,now);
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
