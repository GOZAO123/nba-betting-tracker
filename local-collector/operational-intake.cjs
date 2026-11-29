'use strict';

const {canonical, exact, parse, readBounded, requireThat, sha} = require('./format.cjs');
const {binding, checkedMapping, checkedPlayer, catalogueMatch, validateIntent, signature} = require('./selection.cjs');
const {freezeUnreviewedProviderPlayerPair} = require('./reviewed/provider-player-quote-snapshot');
const {PLANS, profileLimits} = require('./transport.cjs');

const {verifyIsolation} = require('./persistent-isolation.cjs');

const CALLERS = Object.freeze([
  'oddsPapiTournamentProbe', 'oddsPapiNbaOddsProbe', 'oddsPapiDetailedPropsProbe',
  'oddsPapiMarketCatalogProbe', 'oddsPapiVerifiedPropsProbe', 'oddsPapiNbaFeasibilityProbe',
  'oddsPapiNbaMarketAudit', 'oddsPapiNbaIdentitySchemaDiagnostic', 'oddsPapiCollectOneQuote', 'oddsPapiAccountPreflight'
]);
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const tag = value => typeof value === 'string' && /^[a-zA-Z0-9._:/-]{6,128}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const age = (value, now, allowed) => Number.isSafeInteger(value) && value >= 0 && value <= now && now - value <= allowed;
const iso = ms => new Date(ms).toISOString();
const label = synthetic => synthetic ? 'SYNTHETIC_REHEARSAL' : 'OWNER_REVIEWED_GENUINE';

function source(record, type, synthetic, earliest, latest, cap) {
  requireThat(exact(record, ['class','type','reference','capturedAt','digest','raw']) &&
    record.class === label(synthetic) && record.type === type && tag(record.reference) &&
    Number.isSafeInteger(record.capturedAt) && record.capturedAt >= earliest && record.capturedAt <= latest &&
    typeof record.raw === 'string' && Buffer.byteLength(record.raw) <= cap && hex(record.digest), 'INVALID_INTAKE_SOURCE');
  const parsed = parse(Buffer.from(record.raw), cap);
  requireThat(parsed.digest === record.digest &&
    (synthetic || !/synthetic|rehearsal|fake[-_ ]?(?:key|credential)/i.test(record.reference)),
  'INTAKE_PROVENANCE_MISMATCH');
  const visit = [parsed.data];
  while (visit.length) {
    const value = visit.pop();
    if (typeof value === 'string') {
      const normalized = value.replace(/%([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex,16)));
      requireThat(!/apiKey=|Bearer |fake-52d71-secret-/i.test(normalized), 'INTAKE_SECRET_FIELDS_DENIED');
    } else if (value && typeof value === 'object') {
      for (const name of Object.keys(value)) {
        requireThat(!/^(?:apiKey|authorization|credential|secret|password|token)$/i.test(name),
          'INTAKE_SECRET_FIELDS_DENIED');
        visit.push(value[name]);
      }
    }
  }
  return parsed;
}

function verifyPlayerSources(packet, scope, synthetic, now) {
  const {receipt, playerSources, mapping} = packet;
  requireThat(exact(playerSources, ['catalogue','odds','roster']), 'PLAYER_SOURCES_REQUIRED');
  const time = Date.parse(receipt?.quote?.capturedAt);
  const reviewed = Date.parse(receipt?.record?.reviewedAt);
  requireThat(age(time, now, 48 * 3600000) && age(reviewed, now, 48 * 3600000) && time <= reviewed && reviewed <= scope.approvedAt &&
    playerSources.odds?.capturedAt === time, 'PLAYER_RECEIPT_STALE');
  const catalogue = source(playerSources.catalogue, 'ODDSPAPI_CATALOGUE', synthetic,
    time - 900000, time, profileLimits('catalogue')[0]);
  const odds = source(playerSources.odds, 'ODDSPAPI_ODDS', synthetic,
    time, time, profileLimits('odds')[0]);
  const roster = source(playerSources.roster, 'ESPN_ROSTER', synthetic,
    time - 48 * 3600000, reviewed, 2 << 20);
  requireThat(catalogue.digest === receipt.sourceDigests?.priorCatalogue &&
    odds.digest === receipt.sourceDigests?.priorOdds && playerSources.odds.reference === receipt.quote.sourceReference &&
    playerSources.roster.reference === receipt.record.espn.reference &&
    signature(roster.data) === receipt.sourceDigests?.espnRoster &&
    canonical(roster.data) === canonical(receipt.roster), 'PLAYER_SOURCE_DIGEST_MISMATCH');
  catalogueMatch(scope, catalogue);
  const recreated = freezeUnreviewedProviderPlayerPair({fixtureId: scope.fixtureId, marketId: scope.marketId,
    providerPlayerId: scope.providerPlayerId, catalogue: catalogue.data, leagueOdds: odds.data,
    now: time, capturedAt: iso(time), snapshotReference: 'ODDSPAPI_MANUAL_' + odds.digest.slice(0,32).toUpperCase()});
  requireThat(recreated && canonical(recreated) === canonical(receipt.quote) &&
    (synthetic || !/synthetic|rehearsal/i.test(recreated.providerPlayerName)), 'PLAYER_SOURCE_QUOTE_MISMATCH');
  checkedPlayer(scope, receipt, mapping, now);
}

function verifyCutover(cutover, synthetic, now, day) {
  requireThat(exact(cutover, ['class','verifiedAt','cutoffAt','oldKeyInvalidated','exclusiveLocal',
    'reconciledThrough','utcDay','dailyCarryIn','reconciliationDigest','providerCutoffDigest','callers']) &&
    cutover.class === label(synthetic) && age(cutover.verifiedAt, now, 900000) &&
    age(cutover.cutoffAt, cutover.verifiedAt, 86400000) &&
    age(cutover.reconciledThrough, cutover.verifiedAt, 900000) &&
    cutover.reconciledThrough >= cutover.cutoffAt &&
    cutover.oldKeyInvalidated === true && cutover.exclusiveLocal === true && cutover.utcDay === day &&
    Number.isInteger(cutover.dailyCarryIn) && cutover.dailyCarryIn >= 0 && cutover.dailyCarryIn <= 6 &&
    hex(cutover.reconciliationDigest) && hex(cutover.providerCutoffDigest) &&
    Array.isArray(cutover.callers) && cutover.callers.length === CALLERS.length,
  'CUTOVER_NOT_RECONCILED');
  const expected = new Set(CALLERS);
  for (const row of cutover.callers) {
    requireThat(exact(row, ['caller','excludedAt','drainedAt','evidenceDigest']) && expected.delete(row.caller) &&
      age(row.excludedAt, cutover.verifiedAt, 86400000) &&
      age(row.drainedAt, cutover.reconciledThrough, 86400000) && row.drainedAt >= row.excludedAt &&
      hex(row.evidenceDigest), 'CALLER_EXCLUSION_UNVERIFIED');
  }
}

function verifyEntitlement(cutover, subscription, synthetic, scope, now, plan, approval, authorityCutoff) {
  const day = iso(now).slice(0,10);
  const slots = plan.filter(profile => profile !== 'scoreboard').length;
  const persistent = cutover && Object.hasOwn(cutover,'policy');
  if (persistent) verifyIsolation(cutover,synthetic,scope,now,approval,subscription,CALLERS,authorityCutoff);
  else verifyCutover(cutover, synthetic, now, day);
  requireThat(cutover.verifiedAt <= scope.approvedAt, 'CUTOVER_AFTER_APPROVAL');
  requireThat(exact(subscription, ['class','tier','checkedAt','renewalAt','remaining','profiles',
    'bookmaker','sport','tournament','pregameProps','metering','evidenceDigest']) &&
    subscription.class === label(synthetic) && subscription.tier === 'FREE' &&
    age(subscription.checkedAt, now, 900000) && subscription.checkedAt >= cutover.reconciledThrough &&
    subscription.checkedAt <= scope.approvedAt &&
    Number.isSafeInteger(subscription.renewalAt) && subscription.renewalAt > scope.expiry &&
    subscription.renewalAt <= subscription.checkedAt + 32 * 86400000 &&
    Number.isInteger(subscription.remaining) && subscription.remaining >= slots && subscription.remaining <= 250 &&
    Array.isArray(subscription.profiles) && canonical(subscription.profiles) === canonical(plan.filter(p => p !== 'scoreboard')) &&
    subscription.bookmaker === 'betano.pt' && subscription.sport === 'NBA' && subscription.tournament === 132 &&
    subscription.pregameProps === true && subscription.metering === 'ONE_PER_PROVIDER_PROFILE' &&
    hex(subscription.evidenceDigest) && cutover.dailyCarryIn + slots <= 6, 'ENTITLEMENT_OR_HEADROOM_UNKNOWN');
  return Math.min(subscription.renewalAt, subscription.checkedAt + 900000, persistent ? cutover.verifiedAt + 900000 : Infinity, scope.expiry);
}

function verifyOperationalIntake(packet, synthetic, now, authorityCutoff) {
  requireThat(typeof synthetic === 'boolean' && Number.isSafeInteger(now) && now >= 0 &&
    exact(packet, ['schema','class','scope','mapping','receipt','playerSources','bound','subscription','cutover','approval']) &&
    packet.schema === 1 && packet.class === label(synthetic), 'INTAKE_CLASSIFICATION');
  const {scope, mapping, receipt, cutover, subscription, approval} = packet;
  validateIntent(scope, synthetic);
  checkedMapping(scope, mapping);
  requireThat(age(scope.approvedAt, now, 120000) && now < scope.expiry &&
    scope.expiry - scope.approvedAt <= 120000 && scope.expiry <= scope.start - 300000 &&
    scope.start <= now + 72 * 3600000 && iso(scope.approvedAt).slice(0,10) === iso(now).slice(0,10),
  'OPERATIONAL_SCOPE_EXPIRED');
  const plan = PLANS[scope.mode];
  const slots = plan.filter(profile => profile !== 'scoreboard').length;
  const expiresAt = verifyEntitlement(cutover,subscription,synthetic,scope,now,plan,approval,authorityCutoff);
  requireThat(exact(approval, ['class','id','scopeDigest','supportDigest','installationId',
    'issuedAt','expiresAt','estimateRequired','espnApproved','providerMax','espnMax']) &&
    approval.class === label(synthetic) && uuid(approval.id) && uuid(approval.installationId) &&
    approval.scopeDigest === signature(scope) &&
    approval.supportDigest === signature([mapping, receipt, packet.playerSources, packet.bound, subscription, cutover]) &&
    approval.issuedAt === scope.approvedAt && approval.expiresAt === scope.expiry &&
    typeof approval.estimateRequired === 'boolean' &&
    (!approval.estimateRequired || scope.model.status === (synthetic ? 'FROZEN_SYNTHETIC' : 'FROZEN_REVIEWED')) &&
    approval.espnApproved === (scope.mode === 'fresh') && approval.providerMax === slots &&
    approval.espnMax === (scope.mode === 'fresh' ? 1 : 0), 'OWNER_APPROVAL_MISMATCH');
  verifyPlayerSources(packet, scope, synthetic, now);

  let bound = null;
  if (scope.mode === 'bound') {
    requireThat(exact(packet.bound, ['fixtures','scoreboard']), 'BOUND_EVIDENCE_MISSING');
    const fixtures = source(packet.bound.fixtures, 'ODDSPAPI_FIXTURES', synthetic,
      now - 300000, scope.approvedAt, profileLimits('fixtures')[0]);
    const scoreboard = source(packet.bound.scoreboard, 'ESPN_SCOREBOARD', synthetic,
      now - 300000, scope.approvedAt, profileLimits('scoreboard')[0]);
    const captured = Math.min(packet.bound.fixtures.capturedAt, packet.bound.scoreboard.capturedAt);
    requireThat(scope.boundDigest === signature([captured, fixtures.digest, scoreboard.digest]), 'BOUND_DIGEST_MISMATCH');
    bound = binding(scope, fixtures, scoreboard, mapping, now, captured);
  } else {
    requireThat(packet.bound === null, 'FRESH_REQUIRES_FRESH_BINDING');
  }
  return {scope, mapping, receipt, bound, approval, limits: {
    carryIn: cutover.dailyCarryIn, remaining: subscription.remaining,
    expiresAt,
    evidenceDigest: sha(canonical([approval.supportDigest, approval.scopeDigest, approval.id]))
  }};
}

function readOperationalPacket(file) {
  const cap = 64 << 20;
  return parse(readBounded(file, cap), cap).data;
}

module.exports = {CALLERS, source, verifyEntitlement, readOperationalPacket, verifyOperationalIntake};
