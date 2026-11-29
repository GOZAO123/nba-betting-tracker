'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {canonical, exact, parse, plainPath, readBounded, requireThat, sha} = require('./format.cjs');
const {checkedPlayer, signature, validateIntent} = require('./selection.cjs');
const {PLANS} = require('./transport.cjs');

const LIMIT = 20 << 20;
const LABEL = 'SYNTHETIC OFFLINE TEST DATA — EXCLUDED FROM GENUINE RESEARCH';
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const numberToken = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function verifyObservation(entry, op, scope, permits) {
  const {body: value, digest} = entry;
  requireThat(exact(entry, ['body', 'digest']) && sha(canonical(value)) === digest &&
    value?.schemaVersion === 1 && value.synthetic === true &&
    value.kind === 'SYNTHETIC_PLAYER_PROP_TEST_OBSERVATION' &&
    value.bookmakerVerification === 'UNVERIFIED' && canonical(value.scope) === canonical(scope) &&
    value.quote?.bookmakerVerified === false && value.quote.fixtureId === scope.fixtureId &&
    value.quote.marketId === scope.marketId && value.quote.family === scope.family &&
    value.quote.providerPlayerId === scope.providerPlayerId &&
    value.quote.attributedBookmaker === scope.bookmaker &&
    value.quote.capturedAt === value.capturedAt && Number.isSafeInteger(Date.parse(value.capturedAt)) &&
    Date.parse(value.capturedAt) >= scope.approvedAt && Date.parse(value.capturedAt) < op.expiry,
  'INVALID_OBSERVATION');
  const price = value.quote.outcomes?.[scope.side];
  requireThat(exact(value.lexical, ['line', 'price']) && typeof value.lexical.line === 'string' &&
    typeof value.lexical.price === 'string' && numberToken.test(value.lexical.line) &&
    numberToken.test(value.lexical.price) && Number(value.lexical.line) === scope.line &&
    value.quote.line === scope.line && Number(value.lexical.price) === price?.price &&
    price.outcomeId === value.outcomeId && price.price > 1 && price.price <= 1000 &&
    signature(value.bound.mapping) === scope.mappingRevision && value.bound.event.id === scope.eventId &&
    value.bound.fixture.fixtureId === scope.fixtureId &&
    canonical(value.identity) === canonical(checkedPlayer(scope, value.playerReceipt, value.bound.mapping,
      Date.parse(value.capturedAt))), 'INVALID_OBSERVATION_BINDING');

  requireThat(exact(value.sources, ['catalogue', 'odds', 'fixtures', 'scoreboard']) &&
    Object.values(value.sources).every(value => typeof value === 'string' && hex.test(value)) &&
    value.sources.fixtures === value.bound.fixtureSource && value.sources.scoreboard === value.bound.scoreboardSource &&
    permits.every(slot => value.sources[slot.profile] === slot.outcome) &&
    (scope.mode !== 'bound' || scope.boundDigest === signature([value.bound.capturedAt,
      value.sources.fixtures, value.sources.scoreboard])), 'INVALID_OBSERVATION_SOURCES');
}

function verify(bundle) {
  requireThat(exact(bundle, ['version', 'synthetic', 'label', 'content', 'digest']) &&
    bundle.version === 1 && bundle.synthetic === true && bundle.label === LABEL &&
    sha(canonical(bundle.content)) === bundle.digest, 'INVALID_EXPORT_DIGEST');
  const {installation, daily, attempts} = bundle.content;
  requireThat(exact(bundle.content, ['installation', 'daily', 'attempts']) && uuid.test(installation) &&
    Array.isArray(daily) && Array.isArray(attempts), 'INVALID_EXPORT_SCHEMA');
  const totals = new Map();
  const ids = new Set();
  const approvals = new Set();
  const permits = new Set();
  for (const entry of attempts) {
    const {operation: op, scope, slots, observation} = entry;
    validateIntent(scope);
    requireThat(exact(entry, ['operation', 'scope', 'slots', 'observation']) &&
      hex.test(op.id) && !ids.has(op.id) && uuid.test(op.approval) && !approvals.has(op.approval) &&
      op.id === sha(canonical([1, installation, op.generation, op.approval, signature(scope)])) &&
      op.mode === scope.mode && op.day === new Date(scope.approvedAt).toISOString().slice(0, 10) &&
      op.slots === (scope.mode === 'fresh' ? 3 : 2) &&
      ['RESERVED', 'ACTIVE', 'COMPLETE', 'FAILED', 'AMBIGUOUS', 'CANCELLED'].includes(op.status) &&
      Array.isArray(slots) && slots.length === PLANS[scope.mode].length &&
      (op.status === 'COMPLETE') === Boolean(observation), 'INVALID_EXPORT_ATTEMPT');
    ids.add(op.id);
    approvals.add(op.approval);
    for (const [ordinal, slot] of slots.entries()) {
      requireThat(slot.ordinal === ordinal && slot.profile === PLANS[scope.mode][ordinal] &&
        uuid.test(slot.id) && !permits.has(slot.id) &&
        ['ISSUED', 'BURNED', 'CONFIRMED', 'AMBIGUOUS', 'CANCELLED_UNUSED'].includes(slot.status) &&
        (slot.status !== 'CONFIRMED' || hex.test(slot.outcome)) &&
        (op.status !== 'COMPLETE' || slot.status === 'CONFIRMED'), 'INVALID_EXPORT_PERMIT');
      permits.add(slot.id);
    }
    if (observation) verifyObservation(observation, op, scope, slots);
    totals.set(op.day, (totals.get(op.day) ?? 0) + op.slots);
  }

  const seenDays = new Set();
  for (const day of daily) {
    requireThat(exact(day, ['day', 'reserved', 'conservative']) && /^\d{4}-\d{2}-\d{2}$/.test(day.day) &&
      !seenDays.has(day.day) && Number.isInteger(day.reserved) && day.reserved >= 0 && day.reserved <= 6 &&
      Number.isInteger(day.conservative) && day.conservative >= 0 &&
      day.reserved === (totals.get(day.day) ?? 0) + day.conservative, 'INVALID_EXPORT_QUOTA');
    seenDays.add(day.day);
  }
  requireThat([...totals.keys()].every(day => seenDays.has(day)), 'MISSING_EXPORT_QUOTA');
  return {synthetic: true, digest: bundle.digest, attempts: attempts.length,
    observations: attempts.filter(entry => entry.observation).length};
}

function exportBundle(state, file) {
  const {rows} = state.read();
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
  const bundle = {version: 1, synthetic: true, label: LABEL, content, digest: signature(content)};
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
