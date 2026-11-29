'use strict';

const {sha} = require('./format.cjs');
const {signature} = require('./selection.cjs');
const {freezeUnreviewedProviderPlayerPair} = require('./reviewed/provider-player-quote-snapshot');
const {target} = require('./transport.cjs');

const MIN = 60000;
const iso = time => new Date(time).toISOString();
const asBytes = value => Buffer.from(JSON.stringify(value));
function syntheticFixture(mode, now, espnApproval = mode === 'fresh') {
  const start = now + 90 * MIN;
  const fixture = {
    fixtureId: 'synthetic-hoops-01', sportId: 11, tournamentId: 132, statusId: 0,
    hasOdds: true, startTime: iso(start), updatedAt: iso(now - MIN),
    participant1Id: '101', participant1Name: 'Synthetic North', participant2Id: '102',
    participant2Name: 'Synthetic South'
  };
  const market = {
    sportId: 11, marketId: '301', marketName: 'Over Under Player Points (incl. overtime)',
    period: 'result', playerProp: true, handicap: 12.5,
    outcomes: [{outcomeId: '401', outcomeName: 'Over'}, {outcomeId: '402', outcomeName: 'Under'}]
  };
  const player = {playerName: 'Synthetic Player', active: true, changedAt: iso(now - MIN), mainLine: true};
  const odds = workedPrice => [{...fixture, bookmakerOdds: {'betano.pt': {
    bookmakerIsActive: true, markets: {'301': {marketActive: true, outcomes: {
      '401': {players: {'501': {...player, price: workedPrice}}},
      '402': {players: {'501': {...player, price: 2.125}}}
    }}}
  }}}];
  const scoreboard = {events: [{
    id: '201', date: iso(start), season: {type: 2},
    status: {type: {state: 'pre', name: 'STATUS_SCHEDULED', completed: false}},
    competitions: [{competitors: [
      {homeAway: 'home', team: {id: '601', displayName: 'Synthetic North'}},
      {homeAway: 'away', team: {id: '602', displayName: 'Synthetic South'}}
    ]}]
  }]};
  const mapping = {revisionName: 'synthetic-nba-v1', pairs: [
    {providerParticipantId: '101', espnTeamId: '601', homeAway: 'home'},
    {providerParticipantId: '102', espnTeamId: '602', homeAway: 'away'}
  ]};
  const bodies = {
    fixtures: asBytes([fixture]), scoreboard: asBytes(scoreboard),
    catalogue: Buffer.from(JSON.stringify([market]).replace('"handicap":12.5', '"handicap":12.500')),
    odds: Buffer.from(JSON.stringify(odds(1.875)).replace('"price":1.875', '"price":1.8750'))
  };
  const previousOdds = odds(1.85);
  const previousDigest = sha(asBytes(previousOdds));
  const quote = freezeUnreviewedProviderPlayerPair({
    catalogue: [market], leagueOdds: previousOdds, fixtureId: fixture.fixtureId, marketId: '301',
    providerPlayerId: '501', capturedAt: iso(now - 2 * MIN), now: now - 2 * MIN,
    snapshotReference: 'ODDSPAPI_MANUAL_' + previousDigest.slice(0, 32).toUpperCase()
  });
  const roster = {teamId: '601', athletes: [{id: '701', displayName: 'Synthetic Player'}]};
  const receipt = {quote, roster, sourceDigests: {
    priorOdds: previousDigest, priorCatalogue: sha(bodies.catalogue), espnRoster: signature(roster)
  }, record: {
    schemaVersion: 1, reviewMethod: 'MANUAL_TWO_SOURCE_PLAYER_ID_REVIEW', reviewStatus: 'APPROVED',
    reviewedAt: iso(now - MIN), validUntil: iso(start - 5 * MIN),
    provider: {fixtureId: fixture.fixtureId, participantId: '101', playerId: '501',
      playerName: player.playerName, quoteDigest: quote.digest, sourceReference: quote.sourceReference,
      startTime: fixture.startTime},
    espn: {athleteId: '701', displayName: 'Synthetic Player', eventId: '201',
      reference: 'ESPN_SYNTHETIC_ROSTER', teamId: '601'}
  }};
  const scope = {
    synthetic: true, mode, approvedAt: now, expiry: now + 120000, start, espnApproval,
    fixtureId: fixture.fixtureId, eventId: '201', participants: ['101', '102'], espnTeams: ['601', '602'],
    providerPlayerId: '501', espnAthleteId: '701', playerTeam: '601', bookmaker: 'betano.pt',
    marketId: '301', family: 'PTS', period: 'result', line: 12.5, side: 'Over',
    mappingRevision: signature(mapping), playerReceiptDigest: signature(receipt),
    boundDigest: mode === 'bound' ? signature([now - MIN, sha(bodies.fixtures), sha(bodies.scoreboard)]) : null,
    model: {status: 'UNAVAILABLE'}
  };
  return {
    scope, receipt, mapping,
    boundBytes: mode === 'bound' ? {capturedAt: now - MIN, fixtures: bodies.fixtures, scoreboard: bodies.scoreboard} : null,
    response(profile) {
      return {synthetic: true, url: target(profile, start), method: 'GET', proxy: false, retries: 0, tlsVerified: true,
        redirected: false, status: 200, type: 'application/json', body: bodies[profile], elapsedMs: 1};
    }
  };
}

module.exports = {syntheticFixture};
