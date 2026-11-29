'use strict';

const {exact, requireThat} = require('./format.cjs');
const {signature} = require('./selection.cjs');

const policy = 'PERSISTENT_CREDENTIAL_ISOLATION_V1';
// No genuine review anchor is provisioned. Never derive the trusted pin from intake.
const rehearsalCutoff = '5f50705d72b16b71e304464ef771396c2896eddd593d0d8a16769012b5334750';
const protectedServices = ['oddsBackendStatus','ledgerCaptureProspective','ledgerBatchCaptureProspective',
  'ledgerSettleProspective','ledgerAutoSettleProspective','ledgerReconcileReviewedInactive'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fresh = (value,now) => Number.isSafeInteger(value) && value <= now && now-value < 900000;

function verifyIsolation(c, synthetic, scope, now, approval, subscription, callers, authorityCutoff) {
  requireThat((synthetic === true || authorityCutoff) && exact(c,['policy','class','history','snapshot','quota','acceptance',
    'verifiedAt','reconciledThrough','dailyCarryIn']) && c.policy === policy &&
    c.class === (synthetic ? 'SYNTHETIC_REHEARSAL' : 'OWNER_REVIEWED_GENUINE'), 'ISOLATION_POLICY_UNAVAILABLE');
  const cutoff = authorityCutoff ? require('./evidence-authority.cjs').cutoffFor(authorityCutoff,c,scope,approval,synthetic) : rehearsalCutoff;
  const {history:h,snapshot:s,quota:q,acceptance:a} = c;
  requireThat(h && signature(h) === cutoff && h.earliest <= h.latest &&
    h.latest <= c.verifiedAt, 'HISTORICAL_CUTOFF_UNVERIFIED');
  requireThat(exact(s,['cutoffId','cutoffDigest','callers','protected','secretVersion1','cloudReplacement',
    'oneQuote','custody','inherited','activity','drain','reviewDigest','approvalId','installationId']) &&
    s.cutoffId === h.event && s.cutoffDigest === cutoff && fresh(c.verifiedAt,now) &&
    c.verifiedAt <= scope.approvedAt && s.approvalId === approval?.id &&
    s.installationId === approval.installationId && s.secretVersion1 === 'DISABLED' &&
    s.cloudReplacement === false && s.oneQuote === false && ['LOCAL_ONLY','DASHBOARD_ONLY'].includes(s.custody) &&
    s.inherited === 'POSSIBLE' && ['NO_MATCHING_LOGS_NO_SERIES','UNOBSERVED'].includes(s.activity) &&
    s.drain === 'INCONCLUSIVE' && digest(s.reviewDigest), 'ISOLATION_SNAPSHOT_INVALID');
  requireThat(Array.isArray(s.callers) && s.callers.length === callers.length &&
    callers.every(name => s.callers.some(row => exact(row,['name','publicGrant','invokerCheck','evidence']) &&
      row.name === name && row.publicGrant === false && row.invokerCheck === true && digest(row.evidence))) &&
    exact(s.protected,protectedServices) && protectedServices.every(name => {
      const row = s.protected[name];
      return exact(row,['baseline','observed']) && digest(row.baseline) && row.baseline === row.observed;
    }), 'ISOLATION_INVENTORY_INVALID');
  const day = new Date(now).toISOString().slice(0,10);
  requireThat(exact(q,['day','period','periodConfirmed','invalidKeyMetering','externalExposure','reconciliation',
    'meteringEvidence','allowanceDigest']) && q.day === day && q.period === day.slice(0,7) &&
    q.periodConfirmed === true && q.invalidKeyMetering === 'PROVEN_NO_ACCOUNT_DEBIT' &&
    q.externalExposure === 'PROVEN_ZERO_FUTURE_DEBIT' && digest(q.reconciliation) && digest(q.meteringEvidence) &&
    q.allowanceDigest === signature(subscription) && fresh(c.reconciledThrough,now) &&
    c.reconciledThrough >= c.verifiedAt && new Date(c.reconciledThrough).toISOString().slice(0,10) === day &&
    Number.isInteger(c.dailyCarryIn) && c.dailyCarryIn >= 0 && c.dailyCarryIn <= 6, 'EXTERNAL_QUOTA_UNVERIFIED');
  requireThat(exact(a,['architectureReview','ownerAcceptance','binding']) && digest(a.architectureReview) &&
    digest(a.ownerAcceptance) && a.ownerAcceptance !== a.architectureReview &&
    a.binding === signature([policy,h.event,cutoff,s,c.verifiedAt,q,c.reconciledThrough,c.dailyCarryIn,
      scope,subscription,a.architectureReview,a.ownerAcceptance]), 'ISOLATION_ACCEPTANCE_INVALID');
}

module.exports = {verifyIsolation,policy,protectedServices:Object.freeze(protectedServices)};
