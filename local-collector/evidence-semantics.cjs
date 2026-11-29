'use strict';

const {canonical, exact, parse, requireThat, sha} = require('./format.cjs');
const {signature, checkedPlayer} = require('./selection.cjs');
const {officialCatalogueMap} = require('./reviewed/league-market-audit');
const {sanitizeOfflineEspnScoreboard} = require('./reviewed/espn-scoreboard.cjs');

const numberToken = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const hex = /^[a-f0-9]{64}$/;
const iso = ms => new Date(ms).toISOString();
const timestamp = value => {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && iso(ms) === value ? ms : NaN;
};
const equal = (left, right) => canonical(left) === canonical(right);

function verifyPermitLifecycle(operation, slots) {
  const states = slots.map(slot => slot.status);
  const first = states.findIndex(state => state !== 'CONFIRMED');
  const rest = first < 0 ? [] : states.slice(first);
  const only = state => rest.every(value => value === state);
  const [current, ...tail] = rest;
  let valid;
  switch (operation.status) {
    case 'RESERVED': valid = first === 0 && only('ISSUED'); break;
    case 'ACTIVE': valid = first >= 0 && ((first > 0 && only('ISSUED')) ||
      (current === 'BURNED' && tail.every(value => value === 'ISSUED'))); break;
    case 'COMPLETE': valid = first < 0; break;
    case 'FAILED': valid = first !== 0 && only('CANCELLED_UNUSED'); break;
    case 'CANCELLED': valid = first >= 0 && only('CANCELLED_UNUSED'); break;
    case 'AMBIGUOUS': valid = current === 'AMBIGUOUS' && tail.every(value => value === 'CANCELLED_UNUSED'); break;
    default: valid = false;
  }
  requireThat(valid && slots.every(slot => {
    if (slot.status === 'CONFIRMED') return typeof slot.outcome === 'string' && hex.test(slot.outcome);
    if (slot.status === 'AMBIGUOUS') {
      return ['RECOVERY', 'MOCK_RESULT_INVALID', 'MOCK_TIMEOUT', 'MOCK_REJECTED', 'DETACHED_OUTCOME_AMBIGUOUS'].includes(slot.outcome);
    }
    return slot.outcome === null;
  }), 'INVALID_PERMIT_LIFECYCLE');
}

function verifyBound(bound, scope, captured) {
  requireThat(exact(bound, ['capturedAt','fixture','event','mapping','fixtureSource','scoreboardSource']) &&
    Number.isSafeInteger(bound.capturedAt) && bound.capturedAt <= captured &&
    captured - bound.capturedAt <= 300000 &&
    (scope.mode === 'fresh' ? bound.capturedAt >= scope.approvedAt : bound.capturedAt <= scope.approvedAt),
  'INVALID_BOUND_TIME');
  const {fixture, event, mapping} = bound;
  requireThat(signature(mapping) === scope.mappingRevision &&
    exact(mapping, ['revisionName', 'pairs']) && /^[a-z0-9][a-z0-9._-]{0,47}$/.test(mapping.revisionName) &&
    Array.isArray(mapping.pairs) && mapping.pairs.length === 2 &&
    mapping.pairs.every((pair, index) => exact(pair, ['providerParticipantId','espnTeamId','homeAway']) &&
      pair.providerParticipantId === scope.participants[index] && pair.espnTeamId === scope.espnTeams[index] &&
      ['home','away'].includes(pair.homeAway)) && mapping.pairs[0].homeAway !== mapping.pairs[1].homeAway,
  'INVALID_ORDERED_TEAM_BINDING');
  const sanitized = sanitizeOfflineEspnScoreboard({events: [event]})?.events[0];
  requireThat(sanitized && equal(sanitized, event) && event.id === scope.eventId &&
    timestamp(event.date) === scope.start && event.status.type.state === 'pre' &&
    mapping.pairs.every(pair => event.competitions[0].competitors.some(competitor =>
      competitor.homeAway === pair.homeAway && competitor.team.id === pair.espnTeamId)),
  'INVALID_EVENT_PROVENANCE');

  requireThat(exact(fixture, ['schemaVersion','source','reference','capturedAt','fixtureId','startTime',
    'updatedAt','participant1Id','participant1Name','participant2Id','participant2Name','digest']) &&
    fixture.schemaVersion === 1 && fixture.source === 'ODDSPAPI_V4_FIXTURES' &&
    fixture.reference === 'ODDSPAPI_FIXTURES_' + bound.fixtureSource.slice(0, 32).toUpperCase() &&
    fixture.fixtureId === scope.fixtureId && Date.parse(fixture.startTime) === scope.start &&
    timestamp(fixture.capturedAt) === bound.capturedAt &&
    Number.isFinite(Date.parse(fixture.updatedAt)) && Date.parse(fixture.updatedAt) <= bound.capturedAt + 120000 &&
    [fixture.participant1Name, fixture.participant2Name].every(name => typeof name === 'string' &&
      name.length >= 2 && name.length <= 100 && !/[\p{C}<>]/u.test(name)) &&
    equal([fixture.participant1Id, fixture.participant2Id], scope.participants),
  'INVALID_FIXTURE_PROVENANCE');
  const original = [fixture.source, fixture.reference, fixture.capturedAt, fixture.fixtureId, fixture.startTime,
    fixture.updatedAt, fixture.participant1Id, fixture.participant1Name, fixture.participant2Id, fixture.participant2Name];
  requireThat(sha(JSON.stringify(original)) === fixture.digest, 'INVALID_FIXTURE_DIGEST');
}

function verifyQuote(value, scope, captured) {
  const {quote, lexical} = value;
  requireThat(exact(quote, ['schemaVersion','status','source','attributedBookmaker','sourceReference','capturedAt',
    'fixtureId','startTime','providerParticipantIds','providerPlayerId','providerPlayerName','marketId','family','line',
    'outcomes','freshness','mainLineEvidence','digest','bookmakerVerified','espnPlayerVerified','autoLineSelected',
    'captureAllowed']) && quote.schemaVersion === 1 && quote.status === 'UNREVIEWED_PROVIDER_QUOTE' &&
    quote.source === 'ODDSPAPI_V4_ODDS_BY_TOURNAMENTS' &&
    quote.sourceReference === 'ODDSPAPI_MANUAL_' + value.sources.odds.slice(0, 32).toUpperCase() &&
    quote.bookmakerVerified === false && quote.espnPlayerVerified === false &&
    quote.autoLineSelected === false && quote.captureAllowed === false &&
    quote.fixtureId === scope.fixtureId && quote.marketId === scope.marketId && quote.family === scope.family &&
    quote.providerPlayerId === scope.providerPlayerId && quote.attributedBookmaker === scope.bookmaker &&
    quote.providerPlayerName === value.playerReceipt.quote.providerPlayerName && quote.line === scope.line &&
    quote.capturedAt === value.capturedAt && Date.parse(quote.startTime) === scope.start &&
    equal(quote.providerParticipantIds, scope.participants) && quote.freshness === 'FRESH_WITHIN_15_MIN' &&
    exact(quote.outcomes, ['Over','Under']),
  'INVALID_QUOTE_IDENTITY');

  const outcomes = ['Over','Under'].map(side => {
    const row = quote.outcomes[side];
    requireThat(exact(row, ['outcomeId','price','changedAt','mainLineFlag']), 'INVALID_OUTCOME');
    const {outcomeId, price, changedAt, mainLineFlag} = row;
    const changed = Date.parse(changedAt);
    requireThat(typeof outcomeId === 'string' && /^[1-9][0-9]{0,15}$/.test(outcomeId) &&
      typeof price === 'number' && price > 1 && price <= 1000 &&
      Number.isFinite(changed) && changed >= captured - 900000 && changed <= captured + 120000 &&
      [true, false, null].includes(mainLineFlag), 'INVALID_OUTCOME');
    return {outcomeId, price, changedAt, mainLineFlag};
  });
  const flags = outcomes.map(row => row.mainLineFlag);
  const mainLine = flags.every(flag => flag === true) ? 'BOTH_EXPLICIT_FLAGS_UNVERIFIED' :
    flags.some(flag => flag === true) ? 'CONFLICTING_FLAGS' : 'NO_EXPLICIT_FLAGS';
  const selected = quote.outcomes[scope.side];
  requireThat(outcomes[0].outcomeId !== outcomes[1].outcomeId && selected.outcomeId === value.outcomeId &&
    quote.mainLineEvidence === mainLine && exact(lexical, ['line','price']) &&
    [lexical.line, lexical.price].every(token => typeof token === 'string' &&
      token.length <= 256 && numberToken.test(token)) &&
    Number(lexical.line) === scope.line && Number(lexical.price) === selected.price,
  'INVALID_SELECTED_OUTCOME');
  const original = [quote.source, quote.sourceReference, quote.capturedAt, quote.fixtureId, quote.startTime,
    ...quote.providerParticipantIds, quote.providerPlayerId, quote.providerPlayerName, quote.marketId,
    quote.family, quote.line, ...outcomes];
  requireThat(sha(JSON.stringify(original)) === quote.digest, 'INVALID_QUOTE_DIGEST');
  if (value.schemaVersion === 1) return;
  const witness = value.witness;
  requireThat(exact(witness, ['catalogue','selected']) &&
    [witness.catalogue, witness.selected].every(text => typeof text === 'string' &&
      Buffer.byteLength(text) <= 16384), 'INVALID_SOURCE_EXCERPT');
  const catalogue = parse(Buffer.from(witness.catalogue), 16384);
  const entry = parse(Buffer.from(witness.selected), 16384);
  const row = catalogue.data;
  const offer = entry.data;
  const market = officialCatalogueMap([row]).mapped.get(scope.marketId);
  requireThat(row?.period === scope.period && market?.family === scope.family && market.line === scope.line &&
    ['Over','Under'].every(side => market.outcomeSides.get(quote.outcomes[side].outcomeId) === side) &&
    catalogue.lexical(row, 'handicap') === lexical.line && entry.lexical(offer, 'price') === lexical.price &&
    offer?.active === true && offer.playerName === quote.providerPlayerName &&
    offer.changedAt === selected.changedAt && (offer.mainLine ?? null) === selected.mainLineFlag,
  'SOURCE_EXCERPT_MISMATCH');
}

function verifyObservation(entry, op, scope, permits, synthetic = true) {
  const {body: value, digest} = entry;
  const fields = ['schemaVersion','synthetic','kind','bookmakerVerification','scope','capturedAt','bound',
    'identity','playerReceipt','quote','outcomeId','lexical','sources'];
  requireThat(exact(entry, ['body','digest']) && (synthetic ? [1,2].includes(value?.schemaVersion) : value?.schemaVersion === 2) &&
    exact(value, value.schemaVersion === 2 ? [...fields, 'witness'] : fields) &&
    sha(canonical(value)) === digest && value.synthetic === synthetic &&
    value.kind === (synthetic ? 'SYNTHETIC_PLAYER_PROP_TEST_OBSERVATION' : 'ODDSPAPI_REPORTED_BETANO_PT_OBSERVATION') &&
    value.bookmakerVerification === 'UNVERIFIED' && equal(value.scope, scope),
  'INVALID_OBSERVATION');
  const captured = timestamp(value.capturedAt);
  requireThat(captured >= scope.approvedAt && captured < op.expiry && captured < scope.start - 300000,
    'INVALID_CAPTURE_TIME');
  const sources = value.sources;
  requireThat(exact(sources, ['fixtures','scoreboard','catalogue','odds']) &&
    Object.values(sources).every(source => typeof source === 'string' && hex.test(source)) &&
    sources.fixtures === value.bound.fixtureSource && sources.scoreboard === value.bound.scoreboardSource &&
    permits.every(slot => sources[slot.profile] === slot.outcome) &&
    (scope.mode !== 'bound' || scope.boundDigest === signature([value.bound.capturedAt,
      sources.fixtures, sources.scoreboard])), 'INVALID_OBSERVATION_SOURCES');
  verifyBound(value.bound, scope, captured);
  requireThat(equal(value.identity, checkedPlayer(scope, value.playerReceipt, value.bound.mapping, captured)),
    'INVALID_PLAYER_PROVENANCE');
  verifyQuote(value, scope, captured);
}

module.exports = {verifyObservation, verifyPermitLifecycle};
