'use strict';

const {exact, requireThat, sha} = require('./format.cjs');
const {signature, catalogueMatch} = require('./selection.cjs');
const {freezeUnreviewedProviderPlayerPair} = require('./reviewed/provider-player-quote-snapshot');
const {profileLimits} = require('./transport.cjs');
const {source, verifyEntitlement} = require('./operational-intake.cjs');

const bootstrap = require('./bootstrap.cjs');
const ACQUISITION = Object.freeze({
  bootstrap:Object.freeze(['fixtures','catalogue','odds']),
  'source-odds': Object.freeze(['odds']),
  'source-catalogue-odds': Object.freeze(['catalogue','odds'])
});
const isAcquisition = mode => Object.hasOwn(ACQUISITION, mode);
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
const hex = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const label = synthetic => synthetic ? 'SYNTHETIC_REHEARSAL' : 'OWNER_REVIEWED_GENUINE';

function validateAcquisitionScope(scope, synthetic) {
  if (scope?.mode === 'bootstrap') return bootstrap.validateTarget(scope,synthetic);
  requireThat(exact(scope, ['synthetic','mode','approvedAt','expiry','start','espnApproval','fixtureId',
    'participants','marketId','family','period','line','side','playerName','providerPlayerId','catalogueDigest']) &&
    scope.synthetic === synthetic && isAcquisition(scope.mode) && scope.espnApproval === false &&
    [scope.approvedAt,scope.expiry,scope.start].every(Number.isSafeInteger) &&
    scope.approvedAt >= 0 && scope.expiry > scope.approvedAt && scope.expiry - scope.approvedAt <= 120000 &&
    scope.start - 300000 >= scope.expiry &&
    typeof scope.fixtureId === 'string' && (synthetic ? /^synthetic-[a-z0-9-]{1,40}$/.test(scope.fixtureId) :
      /^[a-zA-Z0-9._:-]{1,120}$/.test(scope.fixtureId) && !/synthetic|rehearsal/i.test(scope.fixtureId)) &&
    Array.isArray(scope.participants) && scope.participants.length === 2 && scope.participants.every(id) &&
    scope.participants[0] !== scope.participants[1] && id(scope.marketId) &&
    ['PTS','REB','AST','3PT','PR','PA','RA','PRA'].includes(scope.family) && scope.period === 'result' &&
    typeof scope.line === 'number' && scope.line > 0 && scope.line <= 999.5 && scope.line % 1 === 0.5 &&
    ['Over','Under'].includes(scope.side) &&
    typeof scope.playerName === 'string' && scope.playerName.length >= 2 && scope.playerName.length <= 100 &&
    scope.playerName.trim() === scope.playerName && !/[\p{C}<>]/u.test(scope.playerName) &&
    (synthetic || !/synthetic|rehearsal/i.test(scope.playerName)) &&
    (scope.providerPlayerId === null || id(scope.providerPlayerId)) &&
    (scope.mode === 'source-odds' ? hex(scope.catalogueDigest) : scope.catalogueDigest === null), 'INVALID_ACQUISITION_SCOPE');
}

function verifyAcquisition(packet, synthetic, now, authorityCutoff) {
  requireThat(exact(packet, ['schema','class','scope','catalogue','subscription','cutover','approval']) &&
    packet.schema === 1 && packet.class === label(synthetic), 'INTAKE_CLASSIFICATION');
  const {scope, subscription, cutover, approval} = packet;
  validateAcquisitionScope(scope, synthetic);
  const initial = scope.mode === 'bootstrap';
  requireThat(!initial || (authorityCutoff && cutover?.policy === 'PERSISTENT_CREDENTIAL_ISOLATION_V1'),'AUTHORITY_UNPROVISIONED');
  requireThat(Number.isSafeInteger(now) && scope.approvedAt <= now && now < scope.expiry &&
    scope.start <= now + 72 * 3600000 &&
    new Date(now).toISOString().slice(0,10) === new Date(scope.approvedAt).toISOString().slice(0,10),
  'OPERATIONAL_SCOPE_EXPIRED');
  const plan = ACQUISITION[scope.mode];
  const expiry = verifyEntitlement(cutover, subscription, synthetic, scope, now, plan, approval, authorityCutoff);
  requireThat(exact(approval, ['class','id','installationId','scopeDigest','supportDigest','issuedAt','expiresAt',
    'providerMax','espnMax','purpose']) && approval.class === label(synthetic) && approval.purpose === (initial ? 'BOOTSTRAP' : 'SOURCE_ACQUISITION') &&
    uuid(approval.id) && uuid(approval.installationId) && approval.scopeDigest === signature(scope) &&
    approval.supportDigest === signature([packet.catalogue,subscription,cutover]) &&
    approval.issuedAt === scope.approvedAt && approval.expiresAt === scope.expiry &&
    approval.providerMax === plan.length && approval.espnMax === 0, 'OWNER_APPROVAL_MISMATCH');

  let catalogue = null;
  if (scope.mode === 'source-odds') {
    catalogue = source(packet.catalogue, 'ODDSPAPI_CATALOGUE', synthetic,
      scope.approvedAt - 900000, scope.approvedAt, profileLimits('catalogue')[0]);
    requireThat(catalogue.digest === scope.catalogueDigest, 'ACQUISITION_CATALOGUE_MISMATCH');
    catalogueMatch(scope, catalogue);
  } else {
    requireThat(packet.catalogue === null, 'ACQUISITION_CATALOGUE_MISMATCH');
  }
  return {scope, plan, catalogue, approval, limits: {
    carryIn:cutover.dailyCarryIn, remaining:subscription.remaining, expiresAt:expiry,
    evidenceDigest:signature([approval.supportDigest,approval.scopeDigest,approval.id])
  }};
}

function identifyUnreviewed(scope, catalogue, odds, now) {
  const market = catalogueMatch(scope,catalogue);
  const fixtures = Array.isArray(odds.data) ? odds.data : odds.data?.data ?? odds.data?.fixtures;
  const matches = Array.isArray(fixtures) ? fixtures.filter(row => row?.fixtureId === scope.fixtureId) : [];
  const fixture = matches[0];
  requireThat(matches.length === 1 && Number(fixture.sportId) === 11 && Number(fixture.tournamentId) === 132 &&
    fixture.statusId === 0 && fixture.hasOdds === true && Date.parse(fixture.startTime) === scope.start &&
    String(fixture.participant1Id) === scope.participants[0] &&
    String(fixture.participant2Id) === scope.participants[1], 'ACQUISITION_FIXTURE_MISMATCH');
  const book = fixture.bookmakerOdds?.['betano.pt'];
  const outcomes = book?.markets?.[scope.marketId]?.outcomes;
  const outcomeIds = [...market.outcomeSides.keys()];
  const found = outcomeIds.map(outcomeId => {
    const players = outcomes?.[outcomeId]?.players;
    const entries = Object.entries(players ?? {}).filter(([key,row]) =>
      row?.active === true && row.playerName === scope.playerName &&
      (scope.providerPlayerId === null || key === scope.providerPlayerId));
    return entries.length === 1 && id(entries[0][0]) ? entries[0][0] : null;
  });
  requireThat(found[0] && found.every(key => key === found[0]), 'ACQUISITION_PLAYER_AMBIGUOUS');
  const candidate = freezeUnreviewedProviderPlayerPair({
    fixtureId:scope.fixtureId, providerPlayerId:found[0], marketId:scope.marketId,
    catalogue:catalogue.data, leagueOdds:odds.data, now,capturedAt:new Date(now).toISOString(),
    snapshotReference:'ODDSPAPI_MANUAL_' + odds.digest.slice(0,32).toUpperCase()
  });
  requireThat(candidate && candidate.freshness === 'FRESH_WITHIN_15_MIN', 'ACQUISITION_QUOTE_UNAVAILABLE');
  let witness = {};
  if (scope.mode === 'bootstrap') {
    const outcome = candidate.outcomes[scope.side];
    const player = outcomes[outcome.outcomeId].players[found[0]];
    const team = scope.participants[scope.espnTeams.indexOf(scope.playerTeam)];
    requireThat([0,1].every(i=>{const row=outcomes[outcomeIds[i]].players[found[0]];return row.participantId===undefined || String(row.participantId)===team;}),'BOOTSTRAP_PLAYER_TEAM_MISMATCH');
    const rows=Array.isArray(catalogue.data)?catalogue.data:catalogue.data.data;
    const definition=rows.find(row=>String(row.marketId)===scope.marketId);
    const price=odds.lexical(player,'price'), line=catalogue.lexical(definition,'handicap');
    requireThat(typeof price==='string' && Number(price)===outcome.price && typeof line==='string' && Number(line)===scope.line,'BOOTSTRAP_WITNESS_MISMATCH');
    witness={price,line};
  }
  return {...witness,providerPlayerId:found[0], marketId:scope.marketId, fixtureId:scope.fixtureId,
    quoteDigest:candidate.digest, sourceReference:candidate.sourceReference};
}

function validateSourceRecord(record, scope, profile, sourceDigest, expiry) {
  requireThat(exact(record, ['kind','synthetic','profile','capturedAt','raw','digest','candidate']) &&
    record.kind === 'UNREVIEWED_SOURCE_EVIDENCE' && record.synthetic === scope.synthetic &&
    record.profile === profile && typeof record.raw === 'string' && hex(record.digest) &&
    record.digest === sourceDigest && sha(Buffer.from(record.raw)) === sourceDigest &&
    Number.isSafeInteger(record.capturedAt) && record.capturedAt >= scope.approvedAt && record.capturedAt < expiry,
  'INVALID_SOURCE_RECORD');
  const sourceType = profile === 'fixtures' ? 'ODDSPAPI_FIXTURES' : profile === 'catalogue' ? 'ODDSPAPI_CATALOGUE':'ODDSPAPI_ODDS';
  const decoded = source({class:label(scope.synthetic),type:sourceType,
    reference:'reviewed-local-source',capturedAt:record.capturedAt,digest:record.digest,raw:record.raw},
  sourceType,scope.synthetic,
  scope.approvedAt,expiry,profileLimits(profile)[0]);
  if (scope.mode === 'bootstrap') {
    if (profile === 'fixtures') requireThat(signature(record.candidate) === signature(bootstrap.fixture(scope,decoded,record.capturedAt)),'INVALID_SOURCE_CANDIDATE');
    else if (profile === 'catalogue') requireThat(record.candidate === bootstrap.market(scope,decoded),'INVALID_SOURCE_CANDIDATE');
    else requireThat(record.candidate && id(record.candidate.providerPlayerId),'INVALID_SOURCE_CANDIDATE');
    return decoded;
  }
  if (profile === 'catalogue') {
    requireThat(record.candidate === null, 'INVALID_SOURCE_CANDIDATE');
    catalogueMatch(scope,decoded);
  } else {
    requireThat(exact(record.candidate,['providerPlayerId','marketId','fixtureId','quoteDigest','sourceReference']) &&
      id(record.candidate.providerPlayerId) && (scope.providerPlayerId === null || scope.providerPlayerId === record.candidate.providerPlayerId) &&
      record.candidate.fixtureId === scope.fixtureId && record.candidate.marketId === scope.marketId &&
      hex(record.candidate.quoteDigest) &&
      record.candidate.sourceReference === 'ODDSPAPI_MANUAL_' + sourceDigest.slice(0,32).toUpperCase(), 'INVALID_SOURCE_CANDIDATE');
  }
  return decoded;
}

module.exports = {ACQUISITION,isAcquisition,validateAcquisitionScope,verifyAcquisition,identifyUnreviewed,validateSourceRecord};
