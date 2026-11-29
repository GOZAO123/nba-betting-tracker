'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {canonical, exact, parse, plainPath, readBounded, requireThat, sha} = require('./format.cjs');
const {signature, validateIntent} = require('./selection.cjs');
const {PLANS} = require('./transport.cjs');
const {ACQUISITION,isAcquisition,validateAcquisitionScope,validateSourceRecord,identifyUnreviewed} = require('./source-acquisition.cjs');

const LIMIT = 20 << 20;
const RELEASE_LIMIT = 96 << 20;
const SOURCE_LABEL = 'UNREVIEWED_SOURCE_EVIDENCE';
const LABEL = 'SYNTHETIC OFFLINE TEST DATA — EXCLUDED FROM GENUINE RESEARCH';
const GENUINE_LABEL = 'OddsPapi-reported Betano PT observation';
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const {verifyObservation, verifyPermitLifecycle} = require('./evidence-semantics.cjs');

function verify(bundle) {
  requireThat(exact(bundle, ['version', 'synthetic', 'label', 'content', 'digest']) &&
    [1,2].includes(bundle.version) && typeof bundle.synthetic === 'boolean' &&
    (bundle.synthetic ? bundle.label === LABEL : [GENUINE_LABEL,SOURCE_LABEL].includes(bundle.label)) &&
    sha(canonical(bundle.content)) === bundle.digest, 'INVALID_EXPORT_DIGEST');
  const {installation, daily, attempts} = bundle.content;
  requireThat(exact(bundle.content, ['installation', 'daily', 'attempts']) && uuid.test(installation) &&
    Array.isArray(daily) && Array.isArray(attempts), 'INVALID_EXPORT_SCHEMA');
  const totals = new Map();
  const ids = new Set();
  const approvals = new Set();
  const permits = new Set();
  let active = 0;
  for (const entry of attempts) {
    const {operation: op, scope, slots, observation} = entry;
    const acquisition = bundle.version === 2 && isAcquisition(scope?.mode);
    if (acquisition) validateAcquisitionScope(scope,bundle.synthetic);
    else validateIntent(scope, bundle.synthetic);
    const plan = acquisition ? ACQUISITION[scope.mode] : PLANS[scope.mode];
    requireThat(exact(entry, acquisition ? ['operation','scope','slots','observation','sources'] : ['operation','scope','slots','observation']) &&
      exact(op, ['id','approval','mode','day','period','slots','generation','expiry','status']) &&
      typeof op.id === 'string' && typeof op.approval === 'string' &&
      Number.isSafeInteger(op.generation) && op.generation > 0 &&
      Number.isSafeInteger(op.expiry) && op.expiry > scope.approvedAt &&
      scope.expiry - scope.approvedAt <= 120000 &&
      op.expiry === Math.min(scope.expiry, scope.start - 300000,
        Date.parse(op.day + 'T00:00:00.000Z') + 86400000 - 35000) &&
      op.period === op.day?.slice(0,7) && hex.test(op.id) && !ids.has(op.id) && uuid.test(op.approval) && !approvals.has(op.approval) &&
      op.id === sha(canonical([1, installation, op.generation, op.approval, signature(scope)])) &&
      op.mode === scope.mode && op.day === new Date(scope.approvedAt).toISOString().slice(0, 10) &&
      op.slots === plan.filter(p => p !== 'scoreboard').length &&
      ['RESERVED', 'ACTIVE', 'COMPLETE', 'FAILED', 'AMBIGUOUS', 'CANCELLED'].includes(op.status) &&
      Array.isArray(slots) && slots.length === plan.length &&
      (acquisition ? observation === null : (op.status === 'COMPLETE') === Boolean(observation)), 'INVALID_EXPORT_ATTEMPT');
    if (op.status === 'ACTIVE' || op.status === 'RESERVED') active++;
    ids.add(op.id);
    approvals.add(op.approval);
    for (const [ordinal, slot] of slots.entries()) {
      requireThat(exact(slot, ['id','ordinal','profile','status','outcome']) &&
        typeof slot.id === 'string' && slot.ordinal === ordinal && slot.profile === plan[ordinal] &&
        uuid.test(slot.id) && !permits.has(slot.id) &&
        ['ISSUED', 'BURNED', 'CONFIRMED', 'AMBIGUOUS', 'CANCELLED_UNUSED'].includes(slot.status) &&
        (slot.status !== 'CONFIRMED' || hex.test(slot.outcome)) &&
        (op.status !== 'COMPLETE' || slot.status === 'CONFIRMED'), 'INVALID_EXPORT_PERMIT');
      permits.add(slot.id);
    }
    verifyPermitLifecycle(op, slots);
    if (acquisition) {
      const confirmed = slots.filter(slot => slot.status === 'CONFIRMED');
      requireThat(Array.isArray(entry.sources) && entry.sources.length === confirmed.length, 'INVALID_SOURCE_ARCHIVE');
      let retainedCatalogue;
      const resolved = {...scope,providerPlayerId:null};
      for (const [index, saved] of entry.sources.entries()) {
        const slot = confirmed[index];
        requireThat(exact(saved,['ordinal','record']) && saved.ordinal === slot.ordinal, 'INVALID_SOURCE_ARCHIVE');
        const parsed = validateSourceRecord(saved.record,scope,slot.profile,slot.outcome,op.expiry);
        if (slot.profile === 'fixtures') Object.assign(resolved,saved.record.candidate);
        if (slot.profile === 'catalogue') {
          retainedCatalogue = parsed;
          if (scope.mode === 'bootstrap') resolved.marketId = saved.record.candidate;
        }
        if (slot.profile === 'odds' && retainedCatalogue) {
          requireThat(canonical(identifyUnreviewed(scope.mode === 'bootstrap' ? resolved : scope,retainedCatalogue,parsed,saved.record.capturedAt)) ===
            canonical(saved.record.candidate), 'INVALID_SOURCE_CANDIDATE');
        }
      }
    }
    if (observation) verifyObservation(observation, op, scope, slots, bundle.synthetic);
    totals.set(op.day, (totals.get(op.day) ?? 0) + op.slots);
  }

  const observed = attempts.filter(entry => entry.observation !== null).length;
  const acquired = attempts.filter(entry => isAcquisition(entry.scope.mode));
  if (bundle.version === 2) requireThat(acquired.length <= 1 && attempts.length - acquired.length <= 1,
    'RELEASE_ARCHIVE_MULTIPLE_TRIALS');
  requireThat(bundle.synthetic || (observed > 0 ? bundle.label === GENUINE_LABEL :
    bundle.version === 2 && bundle.label === SOURCE_LABEL && acquired.some(entry => entry.sources.length)),
  'GENUINE_OBSERVATION_UNAVAILABLE');
  requireThat(active <= 1, 'MULTIPLE_ACTIVE_OPERATIONS');
  const seenDays = new Set();
  for (const day of daily) {
    requireThat(exact(day, ['day', 'reserved', 'conservative']) && /^\d{4}-\d{2}-\d{2}$/.test(day.day) &&
      Number.isFinite(Date.parse(day.day + 'T00:00:00Z')) &&
      new Date(day.day + 'T00:00:00Z').toISOString().slice(0,10) === day.day && !seenDays.has(day.day) && Number.isInteger(day.reserved) && day.reserved >= 0 && day.reserved <= 6 &&
      Number.isInteger(day.conservative) && day.conservative >= 0 &&
      day.reserved === (totals.get(day.day) ?? 0) + day.conservative, 'INVALID_EXPORT_QUOTA');
    seenDays.add(day.day);
  }
  requireThat([...totals.keys()].every(day => seenDays.has(day)), 'MISSING_EXPORT_QUOTA');
  return {synthetic: bundle.synthetic, digest: bundle.digest, attempts: attempts.length,
    observations: observed, ...(bundle.version === 2 ? {unreviewedSources:acquired.reduce((n,entry) => n + entry.sources.length,0)} : {})};
}

function exportBundle(state, file) {
  const {rows, status} = state.read();
  const synthetic = status.syntheticOnly;
  const release = Boolean(state.releaseWorkflow);
  requireThat(synthetic || rows.observation.length > 0 || (release && rows.sourceArtifacts.length > 0), 'GENUINE_OBSERVATION_UNAVAILABLE');
  const content = {
    installation: rows.installation[0].id,
    daily: rows.daily,
    attempts: rows.operation.map(({scope, owner, pid, ...operation}) => {
      const saved = rows.observation.find(row => row.operation === operation.id);
      return {
        operation, scope: JSON.parse(scope),
        slots: rows.permit.filter(slot => slot.operation === operation.id)
          .map(({operation, ...slot}) => slot),
        observation: saved ? {body: JSON.parse(saved.body), digest: saved.digest} : null,
        ...(release && isAcquisition(operation.mode) ? {sources:rows.sourceArtifacts.filter(row => row.operation === operation.id)
          .map(row => ({ordinal:row.ordinal,record:JSON.parse(row.body)}))} : {})
      };
    })
  };
  const bundle = {version: release ? 2 : 1, synthetic,
    label: synthetic ? LABEL : rows.observation.length ? GENUINE_LABEL : SOURCE_LABEL, content, digest: signature(content)};
  const checked = verify(bundle);
  const bytes = Buffer.from(canonical(bundle) + '\n');
  requireThat(bytes.length <= (release ? RELEASE_LIMIT : LIMIT), 'EXPORT_TOO_LARGE');
  const target = path.resolve(file);
  plainPath(path.dirname(target), true);
  const fd = fs.openSync(target, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return {...checked, fileSha256: sha(bytes)};
}

function verifyFile(file) {
  const bytes = readBounded(file, RELEASE_LIMIT);
  const decoded = parse(bytes,RELEASE_LIMIT).data;
  requireThat(decoded?.version === 2 || bytes.length <= LIMIT,'EXPORT_TOO_LARGE');
  return {...verify(decoded), fileSha256: sha(bytes)};
}

module.exports = {exportBundle, verifyFile};
