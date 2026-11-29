'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {canonical, exact, parse, plainPath, readBounded, requireThat, sha} = require('./format.cjs');
const {signature, validateIntent} = require('./selection.cjs');
const {PLANS} = require('./transport.cjs');

const LIMIT = 20 << 20;
const LABEL = 'SYNTHETIC OFFLINE TEST DATA — EXCLUDED FROM GENUINE RESEARCH';
const GENUINE_LABEL = 'OddsPapi-reported Betano PT observation';
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const {verifyObservation, verifyPermitLifecycle} = require('./evidence-semantics.cjs');

function verify(bundle) {
  requireThat(exact(bundle, ['version', 'synthetic', 'label', 'content', 'digest']) &&
    bundle.version === 1 && typeof bundle.synthetic === 'boolean' && bundle.label === (bundle.synthetic ? LABEL : GENUINE_LABEL) &&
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
    validateIntent(scope, bundle.synthetic);
    requireThat(exact(entry, ['operation', 'scope', 'slots', 'observation']) &&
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
      op.slots === (scope.mode === 'fresh' ? 3 : 2) &&
      ['RESERVED', 'ACTIVE', 'COMPLETE', 'FAILED', 'AMBIGUOUS', 'CANCELLED'].includes(op.status) &&
      Array.isArray(slots) && slots.length === PLANS[scope.mode].length &&
      (op.status === 'COMPLETE') === Boolean(observation), 'INVALID_EXPORT_ATTEMPT');
    if (op.status === 'ACTIVE' || op.status === 'RESERVED') active++;
    ids.add(op.id);
    approvals.add(op.approval);
    for (const [ordinal, slot] of slots.entries()) {
      requireThat(exact(slot, ['id','ordinal','profile','status','outcome']) &&
        typeof slot.id === 'string' && slot.ordinal === ordinal && slot.profile === PLANS[scope.mode][ordinal] &&
        uuid.test(slot.id) && !permits.has(slot.id) &&
        ['ISSUED', 'BURNED', 'CONFIRMED', 'AMBIGUOUS', 'CANCELLED_UNUSED'].includes(slot.status) &&
        (slot.status !== 'CONFIRMED' || hex.test(slot.outcome)) &&
        (op.status !== 'COMPLETE' || slot.status === 'CONFIRMED'), 'INVALID_EXPORT_PERMIT');
      permits.add(slot.id);
    }
    verifyPermitLifecycle(op, slots);
    if (observation) verifyObservation(observation, op, scope, slots, bundle.synthetic);
    totals.set(op.day, (totals.get(op.day) ?? 0) + op.slots);
  }

  requireThat(bundle.synthetic || attempts.some(entry => entry.observation !== null), 'GENUINE_OBSERVATION_UNAVAILABLE');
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
    observations: attempts.filter(entry => entry.observation).length};
}

function exportBundle(state, file) {
  const {rows, status} = state.read();
  const synthetic = status.syntheticOnly;
  requireThat(synthetic || rows.observation.length > 0, 'GENUINE_OBSERVATION_UNAVAILABLE');
  const content = {
    installation: rows.installation[0].id,
    daily: rows.daily,
    attempts: rows.operation.map(({scope, owner, pid, ...operation}) => {
      const saved = rows.observation.find(row => row.operation === operation.id);
      return {
        operation, scope: JSON.parse(scope),
        slots: rows.permit.filter(slot => slot.operation === operation.id)
          .map(({operation, ...slot}) => slot),
        observation: saved ? {body: JSON.parse(saved.body), digest: saved.digest} : null
      };
    })
  };
  const bundle = {version: 1, synthetic, label: synthetic ? LABEL : GENUINE_LABEL, content, digest: signature(content)};
  const checked = verify(bundle);
  const bytes = Buffer.from(canonical(bundle) + '\n');
  requireThat(bytes.length <= LIMIT, 'EXPORT_TOO_LARGE');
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
  const bytes = readBounded(file, LIMIT);
  return {...verify(parse(bytes, LIMIT).data), fileSha256: sha(bytes)};
}

module.exports = {exportBundle, verifyFile};
