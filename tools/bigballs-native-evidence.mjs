import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bigBallsIdentity } from './bigballs-history.mjs';

export const origin = 'https://api.bigballsdata.com';
export const maxAge = 5 * 60000;
export const buffer = 10 * 60000;
const hour = 3600000;
const profilePath = /^\/v1\/players\/[^/]+\/profile$/;
const profileClockSkewToleranceNs = 2_000_000_000n;
const strictPolicy = Object.freeze({ id: 'strict-pregame:v1',
  fixtureMaxAgeMs: maxAge, membershipMaxAgeMs: maxAge, preservationBufferMs: buffer,
  forecastHorizonMs: null, membership: 'game_lineup' });
const eveningPolicy = Object.freeze({ id: 'evening-research:v1',
  fixtureMaxAgeMs: 6 * hour, membershipMaxAgeMs: 24 * hour, preservationBufferMs: buffer,
  forecastHorizonMs: 12 * hour, membership: 'current_profile' });
export const sides = ['home', 'away'];
export const count = value => Number.isSafeInteger(value) && value >= 0;
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const fingerprint = value => digest(JSON.stringify(value));
export const reference = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function utc(value, roundUp = false) {
  const match = typeof value === 'string' &&
    /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,9}))?Z$/.exec(value);
  const ms = Date.parse(value);
  check(match && Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === match[1], 'Invalid UTC timestamp');
  return ms + (roundUp && /[1-9]/.test((match[2] ?? '').slice(3)) ? 1 : 0);
}

function utcNanoseconds(value) {
  const milliseconds = utc(value);
  const fraction = (value.split('.')[1]?.slice(0, -1) ?? '').padEnd(9, '0');
  return BigInt(milliseconds) * 1_000_000n + BigInt(fraction.slice(3));
}

export function fixturePath(target, initial = false) {
  if (target.fixtureUtcDate !== undefined) {
    const date = target.fixtureUtcDate;
    check(typeof date === 'string' && /^\d{4}-\d\d-\d\d$/.test(date) &&
      count(target.scheduledStartAt) && target.scheduledStartAt <= 8640000000000000 &&
      new Date(target.scheduledStartAt).toISOString().slice(0, 10) === date, 'Invalid broad fixture UTC date');
    return '/v1/matches?sport=basketball&league=nba&date=' + date + '&limit=100&offset=0';
  }
  const { teamId, seasonStartingYear, gameDate } = target;
  bigBallsIdentity('team', teamId);
  check(Number.isInteger(seasonStartingYear) && seasonStartingYear >= 1946 &&
    seasonStartingYear <= 9998 && /^\d{4}-\d\d-\d\d$/.test(gameDate), 'Invalid fixture scope');
  utc(gameDate + 'T00:00:00Z');
  return '/v1/matches?sport=basketball&league=nba&season=' + seasonStartingYear +
    '&team=' + teamId + '&date=' + gameDate + '&type=REG' +
    (initial ? '&status=scheduled' : '') + '&limit=50&offset=0';
}

export function isDatasetKind(value) {
  return value === 'synthetic' || value === 'genuine';
}

export function readArtifact(input, path, now, datasetKind) {
  check(reference(input?.sourceRef) && typeof input.stem === 'string', 'Missing artifact reference');
  const bytes = readFileSync(input.stem + '.body');
  const meta = JSON.parse(readFileSync(input.stem + '.json', 'utf8'));
  return validateArtifact(bytes, meta, input.sourceRef, path, now, datasetKind);
}

export function validateArtifact(bytes, meta, sourceRef, path, now, datasetKind) {
  check(reference(sourceRef), 'Missing artifact reference');
  check(isDatasetKind(datasetKind) && meta.datasetKind === datasetKind && reference(meta.acquisitionRef),
    'Missing or conflicting artifact dataset classification or acquisition provenance');
  const hash = digest(bytes);
  const observedAt = utc(meta.retrievedAtUtc, true);
  check(meta.requestUrl === origin + path && meta.httpStatus === 200 && meta.sha256 === hash &&
    observedAt <= now, 'Artifact URL, status, fingerprint or observation time mismatch');
  const payload = JSON.parse(bytes.toString('utf8'));
  check(payload && typeof payload === 'object' && !payload.error && payload.data != null, 'Invalid artifact response');
  let providerReportedAsOf = payload.meta?.data_as_of ?? payload.meta?.as_of ?? null;
  if (profilePath.test(path)) {
    const timestamps = [payload.data.as_of, payload.meta?.data_as_of, payload.meta?.as_of]
      .filter(value => value != null);
    const instants = timestamps.map(utcNanoseconds);
    check(instants.every(value => value === instants[0]), 'Conflicting player profile effective timestamps');
    providerReportedAsOf = timestamps[0] ?? null;
  }
  return { payload, receipt: { sourceRef, requestUrl: meta.requestUrl, httpStatus: 200,
    rawSha256: hash, retrievedAtUtc: meta.retrievedAtUtc, observedAt, datasetKind, acquisitionRef: meta.acquisitionRef,
    providerVersion: meta.providerVersion ?? null,
    cache: { cached: payload.meta?.cached ?? null, ageMs: payload.meta?.cache_age_ms ?? null },
    providerReportedAsOf } };
}

export function recent(artifact, time) {
  const { receipt } = artifact;
  const { cached, ageMs } = receipt.cache;
  const localDeadline = utc(receipt.retrievedAtUtc) + maxAge;
  // A local receipt bounds when bytes were observed. It does not certify upstream freshness.
  check(cached !== true && (ageMs == null || ageMs === 0) &&
    time >= receipt.observedAt && time < localDeadline,
  'Cached or stale target evidence');
  const effectiveAt = receipt.providerReportedAsOf == null ? null : utc(receipt.providerReportedAsOf);
  check(effectiveAt === null || (effectiveAt <= utc(receipt.retrievedAtUtc) && time < effectiveAt + maxAge),
    'Provider effective status is stale or inconsistent');
  return Math.min(localDeadline, effectiveAt === null ? Infinity : effectiveAt + maxAge);
}

export function fixture(artifact, target, initial = false, verifiedCancellation = false) {
  const { data, pagination, meta } = artifact.payload;
  const broad = target.fixtureUtcDate !== undefined;
  check(Array.isArray(data) && data.length < (broad ? 100 : 50) &&
    meta?.has_more !== true && pagination?.has_more !== true &&
    ((!broad && pagination == null) ||
      (pagination?.total === data.length && pagination.offset === 0 && (!broad || pagination.limit === 100))),
  'Incomplete or ambiguous fixture response');
  const candidates = initial && !broad ? data :
    data.filter(row => row?.id === target.matchId || row?.match_id === target.matchId);
  if (!initial && candidates.length === 0) return { status: 'fixture_missing', conflicting: true };
  check(candidates.length === 1, 'Missing or ambiguous target fixture');
  const row = candidates[0];
  const kickoff = utc(row.kickoff_utc);
  const same = row.id === target.matchId && row.match_id === target.matchId &&
    row.home?.id === target.homeTeamId && row.away?.id === target.awayTeamId &&
    row.season === target.seasonStartingYear && row.season_type === 'Regular Season' &&
    row.game_date === target.gameDate && kickoff === target.scheduledStartAt &&
    row.sport === 'basketball' && row.league === 'NBA' && row.time_precision === 'timestamp';
  const conflicting = !same || ['postponed', 'suspended', 'rescheduled'].includes(row.status) ||
    (row.status === 'cancelled' && !verifiedCancellation);
  if (initial) check(!conflicting && row.status === 'scheduled', 'Conflicting or unresolved scheduled fixture');
  return { status: row.status, conflicting, providerKickoffUtc: row.kickoff_utc, timePrecision: row.time_precision };
}

export function subjectRows(payload, target) {
  const data = payload.data;
  check(sides.every(side => Array.isArray(data?.[side])) &&
    sides.every(side => data[side].every(row => row && typeof row === 'object' && !Array.isArray(row))),
  'Invalid side-grouped player response');
  check([data.match_id, payload.meta?.match_id].every(id => id == null || id === target.matchId),
    'Conflicting match identity in player response');
  return sides.flatMap(side => data[side].filter(row => row.player_id === target.playerId).map(row => ({ side, row })));
}

export function eveningFreshness(artifact, time, maxAgeMs) {
  const { receipt } = artifact;
  const { cached, ageMs } = receipt.cache;
  const retrievedAt = utc(receipt.retrievedAtUtc);
  check((cached === null || typeof cached === 'boolean') && (ageMs === null || count(ageMs)) &&
    (cached !== true || ageMs !== null) && (cached !== false || ageMs === null || ageMs === 0),
  'Unsupported or conflicting evening cache metadata');
  const effective = receipt.providerReportedAsOf;
  const effectiveAt = effective === null ? null : utc(effective);
  let providerClockSkewMs;
  if (effective !== null && receipt.requestUrl?.startsWith(origin) &&
      profilePath.test(receipt.requestUrl.slice(origin.length))) {
    const difference = utcNanoseconds(effective) - utcNanoseconds(receipt.retrievedAtUtc);
    check(difference <= profileClockSkewToleranceNs, 'Player profile effective time exceeds the two-second clock skew tolerance');
    if (difference > 0n) providerClockSkewMs = Number(difference) / 1_000_000;
  } else {
    check(effectiveAt === null || utc(effective, true) <= receipt.observedAt, 'Effective time follows retrieval');
  }
  const freshnessAt = effectiveAt === null ? retrievedAt : Math.min(effectiveAt, retrievedAt);
  const deadline = Math.min(retrievedAt + maxAgeMs, retrievedAt - (ageMs ?? 0) + maxAgeMs,
    freshnessAt + maxAgeMs);
  check(time >= receipt.observedAt && time < deadline, 'Evening evidence is stale');
  return { deadline, effectiveAt,
    ...(providerClockSkewMs === undefined ? {} : { providerClockSkewMs }),
    upstreamFreshness: effectiveAt === null ? 'unknown' : 'provider_reported_effective_time',
    cacheState: cached === true ? 'cached' : cached === false ? 'reported_not_cached' :
      ageMs > 0 ? 'cache_age_reported' : 'unknown' };
}

export function verifyCurrentProfile(artifact, target) {
  const data = artifact.payload.data;
  const nested = data?.player !== undefined;
  const player = nested ? data.player : data;
  // The profile route has an open schema. Authorize only an explicit current-team UUID.
  check(player && typeof player === 'object' && !Array.isArray(player) &&
    player.id === target.playerId && player.sport === 'basketball' &&
    (nested ? player.current_team?.id : player.current_team_id) === target.teamId &&
    (nested ? [data, player] : [player]).every(record =>
      [record.id, record.player_id].every(id => id == null || id === target.playerId) &&
      [record.current_team_id, record.current_team?.id, record.team_id, record.team?.id]
        .every(id => id == null || id === target.teamId) &&
      (record.sport == null || record.sport === 'basketball') &&
      (record.league == null || record.league === 'NBA')),
  'Player profile current membership is unsupported or conflicts with the target');
}

function requireLineup(artifact, target) {
  const rows = subjectRows(artifact.payload, target);
  check(rows.length === 1 && rows[0].side === target.side &&
    (rows[0].row.team_id == null || rows[0].row.team_id === target.teamId),
  'Missing, conflicting or ambiguous game-specific membership');
}
export function targetEvidence(request, now, cutoff, read = readArtifact) {
  const requestedPolicy = request.evidencePolicy === undefined ? strictPolicy.id : request.evidencePolicy;
  check(requestedPolicy === strictPolicy.id || requestedPolicy === eveningPolicy.id, 'Unknown forecast evidence policy');
  const evening = requestedPolicy === eveningPolicy.id;
  const policy = evening ? eveningPolicy : strictPolicy;
  check(evening || request.supportingLineup === undefined, 'Supporting lineup is only available in evening mode');
  const target = request.target;
  check(evening || target.fixtureUtcDate === undefined, 'Broad fixture evidence requires evening mode');
  const { playerId, homeTeamId, awayTeamId, teamId, matchId, scheduledStartAt } = target;
  const namespaced = { player: bigBallsIdentity('player', playerId), match: bigBallsIdentity('match', matchId),
    homeTeam: bigBallsIdentity('team', homeTeamId), awayTeam: bigBallsIdentity('team', awayTeamId) };
  check(homeTeamId !== awayTeamId && [homeTeamId, awayTeamId].includes(teamId) && count(scheduledStartAt) &&
    scheduledStartAt > now + policy.preservationBufferMs, 'Invalid target identity or schedule buffer');
  check(!evening || scheduledStartAt - now <= policy.forecastHorizonMs, 'Evening forecast horizon exceeds 12 hours');
  const scope = { playerId, homeTeamId, awayTeamId, teamId, matchId, scheduledStartAt,
    side: teamId === homeTeamId ? 'home' : 'away', gameDate: target.gameDate,
    seasonStartingYear: target.seasonStartingYear, phase: 'regular', actualTipOffUtc: null, namespaced,
    ...(target.fixtureUtcDate === undefined ? {} : { fixtureUtcDate: target.fixtureUtcDate }) };
  const event = read(request.fixture, fixturePath(scope, true), now, request.datasetKind);
  const membershipPath = evening ? '/v1/players/' + playerId + '/profile' : '/v1/nba/games/' + matchId + '/lineups';
  const membership = read(request.membership, membershipPath, now, request.datasetKind);
  const sources = [event, membership];
  if (evening && request.supportingLineup !== undefined) {
    sources.push(read(request.supportingLineup, '/v1/nba/games/' + matchId + '/lineups',
      now, request.datasetKind));
  }
  const freshness = sources.map((artifact, index) => {
    check(artifact.receipt.observedAt < cutoff, 'Target evidence must precede the cutoff');
    if (!evening) return { deadline: recent(artifact, now) };
    return eveningFreshness(artifact, now, index === 1 ? policy.membershipMaxAgeMs : policy.fixtureMaxAgeMs);
  });
  const schedule = fixture(event, scope, true);
  if (evening) {
    verifyCurrentProfile(membership, scope);
    if (sources.length === 3) requireLineup(sources[2], scope);
  } else requireLineup(membership, scope);
  return { target: { ...scope, ...schedule }, policy,
    receipts: sources.map((artifact, index) => evening
      ? { ...artifact.receipt, freshness: freshness[index] } : artifact.receipt),
    deadline: Math.min(scheduledStartAt - policy.preservationBufferMs, ...freshness.map(item => item.deadline)) };
}
