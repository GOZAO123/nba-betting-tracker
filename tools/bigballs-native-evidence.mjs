import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { bigBallsIdentity } from './bigballs-history.mjs';

export const origin = 'https://api.bigballsdata.com';
export const maxAge = 5 * 60000;
export const buffer = 10 * 60000;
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

export function fixturePath(target, initial = false) {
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
  check(isDatasetKind(datasetKind) && meta.datasetKind === datasetKind && reference(meta.acquisitionRef),
    'Missing or conflicting artifact dataset classification or acquisition provenance');
  const hash = digest(bytes);
  const observedAt = utc(meta.retrievedAtUtc, true);
  check(meta.requestUrl === origin + path && meta.httpStatus === 200 && meta.sha256 === hash &&
    observedAt <= now, 'Artifact URL, status, fingerprint or observation time mismatch');
  const payload = JSON.parse(bytes.toString('utf8'));
  check(payload && typeof payload === 'object' && !payload.error && payload.data != null, 'Invalid artifact response');
  return { payload, receipt: { sourceRef: input.sourceRef, requestUrl: meta.requestUrl, httpStatus: 200,
    rawSha256: hash, retrievedAtUtc: meta.retrievedAtUtc, observedAt, datasetKind, acquisitionRef: meta.acquisitionRef,
    providerVersion: meta.providerVersion ?? null,
    cache: { cached: payload.meta?.cached ?? null, ageMs: payload.meta?.cache_age_ms ?? null },
    providerReportedAsOf: payload.meta?.data_as_of ?? payload.meta?.as_of ?? null } };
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

export function fixture(artifact, target, initial = false) {
  const { data, pagination, meta } = artifact.payload;
  check(Array.isArray(data) && data.length < 50 && meta?.has_more !== true && pagination?.has_more !== true &&
    (pagination == null || (pagination.total === data.length && pagination.offset === 0)),
  'Incomplete or ambiguous fixture response');
  const candidates = initial ? data : data.filter(row => row?.id === target.matchId || row?.match_id === target.matchId);
  if (!initial && candidates.length === 0) return { status: 'fixture_missing', conflicting: true };
  check(candidates.length === 1, 'Missing or ambiguous target fixture');
  const row = candidates[0];
  const kickoff = utc(row.kickoff_utc);
  const same = row.id === target.matchId && row.match_id === target.matchId &&
    row.home?.id === target.homeTeamId && row.away?.id === target.awayTeamId &&
    row.season === target.seasonStartingYear && row.season_type === 'Regular Season' &&
    row.game_date === target.gameDate && kickoff === target.scheduledStartAt &&
    row.sport === 'basketball' && row.league === 'NBA' && row.time_precision === 'timestamp';
  const conflicting = !same || ['postponed', 'cancelled', 'suspended', 'rescheduled'].includes(row.status);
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

export function targetEvidence(request, now, cutoff) {
  const target = request.target;
  const { playerId, homeTeamId, awayTeamId, teamId, matchId, scheduledStartAt } = target;
  const namespaced = { player: bigBallsIdentity('player', playerId), match: bigBallsIdentity('match', matchId),
    homeTeam: bigBallsIdentity('team', homeTeamId), awayTeam: bigBallsIdentity('team', awayTeamId) };
  check(homeTeamId !== awayTeamId && [homeTeamId, awayTeamId].includes(teamId) && count(scheduledStartAt) &&
    scheduledStartAt > now + buffer, 'Invalid target identity or schedule buffer');
  const scope = { playerId, homeTeamId, awayTeamId, teamId, matchId, scheduledStartAt,
    side: teamId === homeTeamId ? 'home' : 'away', gameDate: target.gameDate,
    seasonStartingYear: target.seasonStartingYear, phase: 'regular', actualTipOffUtc: null, namespaced };
  const event = readArtifact(request.fixture, fixturePath(scope, true), now, request.datasetKind);
  const membership = readArtifact(request.membership, '/v1/nba/games/' + matchId + '/lineups', now, request.datasetKind);
  const freshnessDeadlines = [event, membership].map(artifact => {
    check(artifact.receipt.observedAt < cutoff, 'Target evidence must precede the cutoff');
    return recent(artifact, now);
  });
  const schedule = fixture(event, scope, true);
  const rows = subjectRows(membership.payload, scope);
  check(rows.length === 1 && rows[0].side === scope.side &&
    (rows[0].row.team_id == null || rows[0].row.team_id === teamId),
  'Missing, conflicting or ambiguous game-specific membership');
  return { target: { ...scope, ...schedule }, receipts: [event.receipt, membership.receipt],
    deadline: Math.min(scheduledStartAt - buffer, ...freshnessDeadlines) };
}
