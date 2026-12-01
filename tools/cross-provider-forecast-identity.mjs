import { createHash } from 'node:crypto';

export const identityContract = 'nba:bigballs-espn:forecast-identity:v1';
const hour = 3600000;
const providers = ['bigballs', 'espn'];
const sha = value => createHash('sha256').update(value).digest('hex');
const isSha = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const ref = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const idPatterns = {
  bigballs: /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
  espn: /^[1-9][0-9]{0,19}$/
};

function check(condition, message) {
  if (!condition) throw new TypeError(message);
}

export function forecastIdentity(provider, kind, id) {
  check(providers.includes(provider) && ['player', 'team', 'match'].includes(kind) &&
    typeof id === 'string' && idPatterns[provider].test(id) &&
    id !== '00000000-0000-0000-0000-000000000000', 'Invalid provider identity');
  return provider + ':nba:' + kind + ':' + id;
}

function readPair(pair, kind) {
  check(pair && Object.keys(pair).length === 2, 'Expected one identity in each provider namespace');
  return Object.fromEntries(providers.map(provider => [provider, forecastIdentity(provider, kind, pair[provider])]));
}

// The digest is an independent reviewer trust pin, not a value supplied by the research request.
function reviewedEvidence(review, reviewSha256, originals, cutoff) {
  check(Buffer.isBuffer(review) && isSha(reviewSha256) && sha(review) === reviewSha256,
    'Reviewed evidence fingerprint mismatch');
  const packet = JSON.parse(review.toString('utf8'));
  check(packet?.contract === identityContract && packet.status === 'verified' && ref(packet.reviewRef) &&
    time(packet.reviewedAt) && packet.reviewedAt < cutoff && Array.isArray(packet.sources) &&
    packet.sources.length > 0 && originals instanceof Map, 'Missing or late verified review provenance');
  const receiptByRef = new Map();
  for (const receipt of packet.sources) {
    check(ref(receipt?.sourceRef) && !receiptByRef.has(receipt.sourceRef) && isSha(receipt.rawSha256) &&
      ['bigballs', 'espn', 'authority'].includes(receipt.provider) &&
      ref(receipt.authorityRef) && time(receipt.observedAt) && receipt.observedAt <= packet.reviewedAt &&
      receipt.observedAt < cutoff, 'Missing, duplicate or late source provenance');
    const original = originals.get(receipt.sourceRef);
    check(Buffer.isBuffer(original) && sha(original) === receipt.rawSha256, 'Original evidence fingerprint mismatch');
    receiptByRef.set(receipt.sourceRef, receipt);
  }
  return { packet, receiptByRef };
}

function supportingSources(claim, receiptByRef, requiredProviders) {
  const sources = claim?.sourceRefs;
  check(claim?.status === 'verified' && Array.isArray(sources) && new Set(sources).size === sources.length &&
    sources.every(key => receiptByRef.has(key)), 'Missing or unverified claim provenance');
  const receipts = sources.map(key => receiptByRef.get(key));
  check(requiredProviders.every(provider => receipts.some(row => row.provider === provider)),
    'Missing source from a required authority');
  return receipts;
}

function verifiedBridge(claim, kind, receiptByRef) {
  const sources = supportingSources(claim, receiptByRef, [...providers, 'authority']);
  const pair = readPair(claim.ids, kind);
  const proof = claim.proof;
  check(proof?.method === 'documented_direct_crosswalk' || proof?.method === 'shared_nba_league_id',
    'Name-only linkage is insufficient');
  check(ref(proof.authorityRef) && sources.some(row =>
    row.provider === 'authority' && row.authorityRef === proof.authorityRef), 'Missing documented crosswalk authority');
  if (proof.method === 'shared_nba_league_id') {
    check(typeof proof.bigballsLeagueId === 'string' && /^[1-9][0-9]*$/.test(proof.bigballsLeagueId) &&
      proof.bigballsLeagueId === proof.espnLeagueId, 'Conflicting shared league identifiers');
  }
  return { keys: pair, sourceRefs: claim.sourceRefs, status: claim.status, proof };
}

function currentClaim(claim, provider, receiptByRef, cutoff, maxAge) {
  const receipts = supportingSources(claim, receiptByRef, [provider]);
  check(time(claim.asOf) && claim.asOf < cutoff && cutoff - claim.asOf <= maxAge &&
    receipts.every(row => claim.asOf <= row.observedAt && cutoff - row.observedAt <= maxAge),
  'Stale, late or inconsistent current evidence');
}

function providerClaim(rows, provider) {
  check(Array.isArray(rows) && rows.length === 2, 'Expected one reviewed claim per provider');
  const matches = rows.filter(row => row?.provider === provider);
  check(matches.length === 1, 'Duplicate or missing provider claim');
  return matches[0];
}

/**
 * Evaluate a vetted offline packet. The caller must pin the independently reviewed
 * digest and supply the original evidence bytes. This interface cannot freeze a forecast.
 */
export function verifyCrossProviderForecastIdentity(request, { review, reviewSha256, originals }) {
  const cutoff = request?.cutoff;
  const checkedAt = Date.now();
  check(request?.contract === identityContract && time(cutoff) && cutoff <= checkedAt &&
    time(request.scheduledStartAt) && request.scheduledStartAt > checkedAt &&
    Number.isInteger(request.seasonEndingYear) && request.seasonEndingYear >= 1947 &&
    request.seasonEndingYear <= 9999 && request.phase === 'regular' &&
    ['home', 'away'].includes(request.playerSide), 'Invalid prospective target scope or cutoff');
  const requestedPlayers = readPair(request.playerIds, 'player');
  const requestedEvents = readPair(request.eventIds, 'match');
  const requestedHome = readPair(request.homeTeamIds, 'team');
  const requestedAway = readPair(request.awayTeamIds, 'team');
  const { packet, receiptByRef } = reviewedEvidence(review, reviewSha256, originals, cutoff);

  check(Array.isArray(packet.players) && packet.players.length === 1, 'Ambiguous or missing player mapping');
  const player = verifiedBridge(packet.players[0], 'player', receiptByRef);
  check(providers.every(provider => player.keys[provider] === requestedPlayers[provider]),
    'Conflicting player identifiers');

  check(Array.isArray(packet.teams) && packet.teams.length === 2 &&
    packet.teams.filter(row => row.side === 'home').length === 1 &&
    packet.teams.filter(row => row.side === 'away').length === 1, 'Expected unique home and away team mappings');
  const teams = Object.fromEntries(packet.teams.map(row => [row.side, verifiedBridge(row, 'team', receiptByRef)]));
  check(providers.every(provider => teams.home.keys[provider] !== teams.away.keys[provider] &&
    teams.home.keys[provider] === requestedHome[provider] && teams.away.keys[provider] === requestedAway[provider]),
    'Duplicate or conflicting team identities');
  check(teams.home.proof.method !== 'shared_nba_league_id' || teams.away.proof.method !== 'shared_nba_league_id' ||
    teams.home.proof.bigballsLeagueId !== teams.away.proof.bigballsLeagueId, 'Duplicate shared team league identity');

  const events = {};
  const memberships = {};
  for (const provider of providers) {
    const schedule = providerClaim(packet.schedules, provider);
    currentClaim(schedule, provider, receiptByRef, cutoff, 6 * hour);
    check(schedule.completeForTarget === true && Array.isArray(schedule.candidates) &&
      schedule.candidates.length === 1, 'Missing or ambiguous target event candidate');
    const event = schedule.candidates[0];
    check(forecastIdentity(provider, 'match', event.id) === requestedEvents[provider] &&
      forecastIdentity(provider, 'team', event.homeId) === teams.home.keys[provider] &&
      forecastIdentity(provider, 'team', event.awayId) === teams.away.keys[provider],
    'Target event or participants conflict');
    const endingYear = provider === 'bigballs' ? event.season + 1 : event.season;
    check(Number.isInteger(event.season) && endingYear === request.seasonEndingYear &&
      event.phase === request.phase && event.scheduledStartAt === request.scheduledStartAt &&
      event.status === 'scheduled' && event.scheduleStatus === 'confirmed' && ref(event.revision),
    'Target season, phase or schedule conflict or unresolved reschedule');

    const roster = providerClaim(packet.rosters, provider);
    currentClaim(roster, provider, receiptByRef, cutoff, 24 * hour);
    check(roster.completeForSubject === true && Array.isArray(roster.memberships) &&
      roster.memberships.length === 1, 'Missing or ambiguous current membership');
    const member = roster.memberships[0];
    check(member.status === 'active' && forecastIdentity(provider, 'player', member.playerId) === player.keys[provider] &&
      forecastIdentity(provider, 'team', member.teamId) === teams[request.playerSide].keys[provider],
    'Current membership conflicts with target team');
    events[provider] = { key: requestedEvents[provider], status: event.status, scheduleStatus: event.scheduleStatus,
      revision: event.revision, providerSeason: event.season, asOf: schedule.asOf, sourceRefs: schedule.sourceRefs };
    memberships[provider] = { playerKey: player.keys[provider], teamKey: teams[request.playerSide].keys[provider],
      status: member.status, asOf: roster.asOf, sourceRefs: roster.sourceRefs };
  }

  return {
    contract: identityContract, status: 'verified_offline_linkage_only', cutoff, checkedAt,
    history: { subjectKey: player.keys.bigballs, ordering: 'provider_reported_nba_local_game_date',
      verifiedPlayedUtcDay: null, actualTipOffUtc: null },
    futureTarget: {
      player, teams, playerSide: request.playerSide, events, memberships,
      seasonEndingYear: request.seasonEndingYear, phase: request.phase, scheduledStartAt: request.scheduledStartAt,
      actualTipOffUtc: null
    },
    provenance: { reviewRef: packet.reviewRef, reviewedAt: packet.reviewedAt,
      reviewSha256, sources: [...receiptByRef.values()] },
    authorizedForForecastFreeze: false, authorizedForSettlement: false
  };
}
