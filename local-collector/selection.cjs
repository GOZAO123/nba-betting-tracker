'use strict';

const {canonical, exact, requireThat, sha} = require('./format.cjs');
const {extractOfflineFixtureTeamEvidence} = require('./reviewed/offline-fixture-team-evidence');
const {sanitizeOfflineEspnScoreboard} = require('./reviewed/espn-scoreboard.cjs');
const {officialCatalogueMap} = require('./reviewed/league-market-audit');
const {freezeUnreviewedProviderPlayerPair} = require('./reviewed/provider-player-quote-snapshot');
const {makeReviewedPlayerBridgeResolver} = require('./reviewed/offer-player-crosswalk');

const families = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const id = /^[1-9][0-9]{0,15}$/;
const hex = /^[a-f0-9]{64}$/;
const stable = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const ISO = ms => new Date(ms).toISOString();
const signature = value => sha(canonical(value));

function validateIntent(scope, synthetic = true) {
  requireThat(exact(scope, ['synthetic', 'mode', 'approvedAt', 'expiry', 'start', 'espnApproval', 'fixtureId',
    'eventId', 'participants', 'espnTeams', 'providerPlayerId', 'espnAthleteId', 'playerTeam',
    'bookmaker', 'marketId', 'family', 'period', 'line', 'side', 'mappingRevision', 'model', 'playerReceiptDigest',
    'boundDigest']), 'INVALID_SCOPE_FIELDS');
  requireThat(scope.synthetic === synthetic && ['fresh', 'bound'].includes(scope.mode) &&
    (scope.mode === 'fresh' ? scope.espnApproval === true && scope.boundDigest === null :
      scope.espnApproval === false && hex.test(scope.boundDigest)) &&
    typeof scope.fixtureId === 'string' && (synthetic ? /^synthetic-[a-z0-9-]{1,40}$/.test(scope.fixtureId) :
      /^[a-zA-Z0-9._:-]{1,120}$/.test(scope.fixtureId) && !/synthetic|rehearsal/i.test(scope.fixtureId)) &&
    Array.isArray(scope.participants) && scope.participants.length === 2 &&
    Array.isArray(scope.espnTeams) && scope.espnTeams.length === 2 &&
    [...scope.participants, ...scope.espnTeams, scope.eventId, scope.providerPlayerId, scope.espnAthleteId,
      scope.marketId, scope.playerTeam].every(value => typeof value === 'string' && id.test(value)) &&
    new Set(scope.participants).size === 2 && new Set(scope.espnTeams).size === 2 &&
    scope.espnTeams.includes(scope.playerTeam) && scope.bookmaker === 'betano.pt' &&
    families.includes(scope.family) && scope.period === 'result' &&
    typeof scope.line === 'number' && scope.line >= 0.5 && scope.line <= 999.5 &&
    scope.line % 1 === 0.5 && ['Over', 'Under'].includes(scope.side) &&
    [scope.mappingRevision, scope.playerReceiptDigest].every(value => typeof value === 'string' && hex.test(value)) &&
    [scope.approvedAt, scope.expiry, scope.start].every(Number.isSafeInteger) &&
    scope.start > scope.expiry && scope.expiry > scope.approvedAt && scope.approvedAt >= 0, 'INVALID_SCOPE');
  const model = scope.model;
  if (exact(model, ['status'])) {
    requireThat(model.status === 'UNAVAILABLE', 'INVALID_MODEL');
  } else {
    requireThat(exact(model, ['status', 'version', 'estimate', 'inputs', 'inputDigest']) &&
      model.status === (synthetic ? 'FROZEN_SYNTHETIC' : 'FROZEN_REVIEWED') && typeof model.version === 'string' && stable.test(model.version) &&
      typeof model.estimate === 'number' && model.estimate >= 0 && model.estimate <= 1 &&
      model.inputs && typeof model.inputs === 'object' && !Array.isArray(model.inputs) &&
      Object.keys(model.inputs).length >= 1 && Object.keys(model.inputs).length <= 32 &&
      Object.entries(model.inputs).every(([key, value]) => stable.test(key) && Number.isFinite(value)) &&
      typeof model.inputDigest === 'string' && model.inputDigest === signature(model.inputs), 'INVALID_MODEL');
  }
}

function normalizeScoreboard(data) {
  if (!Array.isArray(data?.events) || data.events.length > 40) return null;
  const events = data.events.map(event => {
    const date = event?.date;
    if (typeof date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.test(date)) return null;
    const day = date.slice(0, 10);
    const calendarDate = Date.parse(day + 'T00:00:00Z');
    const time = Date.parse(date);
    if (!Number.isFinite(calendarDate) || ISO(calendarDate).slice(0, 10) !== day ||
        !Number.isFinite(time) || date.slice(11, 13) >= '24') return null;
    return {...event, date: ISO(time)};
  });
  return sanitizeOfflineEspnScoreboard({events});
}

function checkedMapping(scope, mapping) {
  requireThat(exact(mapping, ['revisionName', 'pairs']) && typeof mapping.revisionName === 'string' &&
    stable.test(mapping.revisionName) && scope.mappingRevision === signature(mapping) &&
    Array.isArray(mapping.pairs) && mapping.pairs.length === 2 &&
    mapping.pairs.every((row, index) => exact(row, ['providerParticipantId', 'espnTeamId', 'homeAway']) &&
      row.providerParticipantId === scope.participants[index] && row.espnTeamId === scope.espnTeams[index] &&
      ['home', 'away'].includes(row.homeAway)) && mapping.pairs[0].homeAway !== mapping.pairs[1].homeAway,
  'MAPPING_MISMATCH');
}

function binding(scope, fixtures, scoreboard, mapping, now, capturedAt) {
  checkedMapping(scope, mapping);
  requireThat(Number.isSafeInteger(capturedAt) && capturedAt <= now && now - capturedAt <= 300000 &&
    now < scope.start - 300000, 'BOUND_EVIDENCE_STALE');

  const reference = 'ODDSPAPI_FIXTURES_' + fixtures.digest.slice(0, 32).toUpperCase();
  const extracted = extractOfflineFixtureTeamEvidence(fixtures.data, {reference, capturedAt: ISO(capturedAt)}, now);
  const matching = extracted?.records.filter(row => row.participant1Id === scope.participants[0] &&
    row.participant2Id === scope.participants[1] && Date.parse(row.startTime) === scope.start);
  requireThat(matching?.length === 1 && matching[0].fixtureId === scope.fixtureId, 'FIXTURE_MISMATCH');

  const sanitized = normalizeScoreboard(scoreboard.data);
  const events = sanitized?.events.filter(event => Date.parse(event.date) === scope.start &&
    mapping.pairs.every(row => event.competitions[0].competitors.some(c =>
      c.team.id === row.espnTeamId && c.homeAway === row.homeAway)));
  requireThat(events?.length === 1 && events[0].id === scope.eventId &&
    events[0].status.type.state === 'pre', 'ESPN_EVENT_MISMATCH');
  return {capturedAt, fixture: matching[0], event: events[0], mapping,
    fixtureSource: fixtures.digest, scoreboardSource: scoreboard.digest};
}

function checkedPlayer(scope, receipt, mapping, now) {
  requireThat(exact(receipt, ['record', 'quote', 'roster', 'sourceDigests']) &&
    exact(receipt.sourceDigests, ['priorOdds', 'priorCatalogue', 'espnRoster']) &&
    [receipt.sourceDigests?.priorOdds, receipt.sourceDigests?.priorCatalogue, receipt.sourceDigests?.espnRoster]
      .every(value => typeof value === 'string' && hex.test(value)) &&
    receipt.sourceDigests.espnRoster === signature(receipt.roster) &&
    scope.playerReceiptDigest === signature(receipt), 'PLAYER_RECEIPT_INTEGRITY');
  const resolve = makeReviewedPlayerBridgeResolver([receipt.record], () => now);
  const matched = resolve({
    quote: receipt.quote, espnRoster: receipt.roster,
    reviewedTeamBridge: {espnEventId: scope.eventId, teamBridge: mapping.pairs.map(row => ({
      providerParticipantId: row.providerParticipantId, espnTeamId: row.espnTeamId
    }))}
  });
  requireThat(matched?.providerPlayerId === scope.providerPlayerId &&
    matched.espnAthleteId === scope.espnAthleteId && matched.espnTeamId === scope.playerTeam &&
    receipt.quote.fixtureId === scope.fixtureId && Date.parse(receipt.quote.startTime) === scope.start &&
    receipt.quote.providerParticipantIds.every((value, index) => value === scope.participants[index]),
  'PLAYER_IDENTITY_MISMATCH');
  return matched;
}

function catalogueMatch(scope, catalogue) {
  const definition = officialCatalogueMap(catalogue.data).mapped.get(scope.marketId);
  requireThat(definition?.family === scope.family && definition.line === scope.line, 'CATALOGUE_MISMATCH');
  return definition;
}

function observation(scope, catalogue, odds, bound, receipt, now) {
  const match = checkedPlayer(scope, receipt, bound.mapping, now);
  const definition = catalogueMatch(scope, catalogue);
  const quote = freezeUnreviewedProviderPlayerPair({
    fixtureId: scope.fixtureId, providerPlayerId: scope.providerPlayerId, marketId: scope.marketId,
    catalogue: catalogue.data, leagueOdds: odds.data, now, capturedAt: ISO(now),
    snapshotReference: 'ODDSPAPI_MANUAL_' + odds.digest.slice(0, 32).toUpperCase()
  });
  requireThat(quote?.freshness === 'FRESH_WITHIN_15_MIN' &&
    quote.providerPlayerName === receipt.quote.providerPlayerName && Date.parse(quote.startTime) === scope.start &&
    quote.providerParticipantIds.every((value, index) => value === scope.participants[index]), 'QUOTE_MISMATCH');
  const fixtures = Array.isArray(odds.data) ? odds.data : odds.data.data ?? odds.data.fixtures;
  const providerFixture = fixtures.find(row => row.fixtureId === scope.fixtureId);
  const definitions = Array.isArray(catalogue.data) ? catalogue.data : catalogue.data.data;
  const market = definitions.find(row => String(row.marketId) === scope.marketId);
  const outcomeId = quote.outcomes[scope.side].outcomeId;
  requireThat(definition.outcomeSides.get(outcomeId) === scope.side && market.period === scope.period,
    'QUOTE_SELECTION_MISMATCH');
  const entry = providerFixture.bookmakerOdds[scope.bookmaker].markets[scope.marketId]
    .outcomes[outcomeId].players[scope.providerPlayerId];
  const lexical = {line: catalogue.lexical(market, 'handicap'), price: odds.lexical(entry, 'price')};
  requireThat(typeof lexical.line === 'string' && typeof lexical.price === 'string' &&
    Number(lexical.line) === scope.line && Number(lexical.price) === quote.outcomes[scope.side].price,
  'ORIGINAL_LEXEME_UNAVAILABLE');
  const witness = {catalogue: catalogue.witness(market), selected: odds.witness(entry)};
  requireThat(typeof witness.catalogue === 'string' && typeof witness.selected === 'string',
    'ORIGINAL_SOURCE_EXCERPT_UNAVAILABLE');
  return {
    schemaVersion: 2, synthetic: scope.synthetic, kind: scope.synthetic ? 'SYNTHETIC_PLAYER_PROP_TEST_OBSERVATION' : 'ODDSPAPI_REPORTED_BETANO_PT_OBSERVATION',
    bookmakerVerification: 'UNVERIFIED', scope, capturedAt: ISO(now), bound, identity: match,
    playerReceipt: receipt, quote, outcomeId, lexical, witness,
    sources: {catalogue: catalogue.digest, odds: odds.digest,
      fixtures: bound.fixtureSource, scoreboard: bound.scoreboardSource}
  };
}

module.exports = {binding, catalogueMatch, checkedMapping, checkedPlayer, observation, signature, validateIntent};
