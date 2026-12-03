import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const origin = 'https://api.bigballsdata.com';
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const validUuid = value => typeof value === 'string' && uuid.test(value) && value !== '00000000-0000-0000-0000-000000000000';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const fields = { PTS: 'points', REB: 'rebounds', AST: 'assists', '3PT': 'three_pointers_made' };
const logFields = { PTS: 'pts', REB: 'reb', AST: 'ast', '3PT': 'fg3m' };
const sideNames = ['home', 'away'];

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

export function bigBallsIdentity(kind, nativeId) {
  requireEvidence(['player', 'team', 'match'].includes(kind) && validUuid(nativeId), 'Invalid Big Balls identity');
  return { namespace: 'bigballs:nba', kind, nativeId, key: 'bigballs:nba:' + kind + ':' + nativeId };
}

function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const time = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === day;
}

function utcTime(value) {
  const match = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.(\d{1,9}))?Z$/.exec(value);
  requireEvidence(match && validDay(match[1]), 'Invalid UTC timestamp');
  const milliseconds = Date.parse(value);
  requireEvidence(Number.isFinite(milliseconds), 'Invalid UTC timestamp');
  // A conservative upper bound when the capture clock has sub-millisecond precision.
  return milliseconds + (/[1-9]/.test((match[2] ?? '').slice(3)) ? 1 : 0);
}

function readEvidence(stem, path, sourceRef) {
  const metadata = JSON.parse(readFileSync(stem + '.json', 'utf8'));
  const bytes = readFileSync(stem + '.body');
  return validateHistoryResponse(bytes, metadata, path, sourceRef);
}

export function validateHistoryResponse(bytes, metadata, path, sourceRef) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  requireEvidence(metadata.requestUrl === origin + path && metadata.httpStatus === 200 &&
    metadata.sha256 === hash, 'URL, HTTP status or SHA-256 mismatch for ' + sourceRef);
  const observedByEpochMs = utcTime(metadata.retrievedAtUtc);
  const payload = JSON.parse(bytes.toString('utf8'));
  requireEvidence(object(payload) && !payload.error, 'Unexpected response for ' + sourceRef);
  return {
    payload,
    source: { sourceRef, requestUrl: metadata.requestUrl, httpStatus: 200,
      retrievedAtUtc: metadata.retrievedAtUtc, observedByEpochMs, rawSha256: hash }
  };
}

function minutesOf(row) {
  const { minutes, seconds_played: seconds } = row;
  const reported = { wholeMinutes: minutes ?? null, exactSeconds: seconds ?? null };
  // Match the statistical feature engine's positive model-input range of 1 second to 60 minutes.
  const maximumMinutes = 60;
  const secondsPerMinute = 60;
  if ((typeof minutes === 'number' && minutes > maximumMinutes) ||
      (typeof seconds === 'number' && seconds > maximumMinutes * secondsPerMinute)) {
    return { ...reported, status: 'out_of_range_playing_time', precision: null };
  }
  if (minutes == null) {
    return { ...reported, status: 'missing_minutes', precision: null };
  }
  if (!count(minutes) || (seconds != null && (!count(seconds) ||
      Math.floor((seconds + secondsPerMinute / 2) / secondsPerMinute) !== minutes))) {
    return { ...reported, status: 'invalid_minutes', precision: null };
  }
  return {
    status: (seconds ?? minutes) > 0 ? 'played' : 'no_positive_play_time',
    ...reported,
    precision: seconds == null ? 'whole_minutes' : 'exact_seconds'
  };
}

function parseBox({ payload, source }, match, sides) {
  const id = match.match_id;
  const { data, meta } = payload;
  requireEvidence(object(data) && sideNames.every(side => Array.isArray(data[side])) &&
    meta?.box_available === true && count(meta.players_unassigned) &&
    meta.players_returned === data.home.length + data.away.length &&
    [data.match_id, meta.match_id].every(value => value == null || value === id),
  'Invalid box schema or conflicting match identity for ' + id);

  const identities = new Map();
  for (const row of [...data.home, ...data.away]) {
    requireEvidence(object(row), 'Invalid player row for ' + id);
    if (validUuid(row.player_id)) identities.set(row.player_id, (identities.get(row.player_id) ?? 0) + 1);
  }
  const players = sideNames.flatMap(side => data[side].map(row => {
    const identity = validUuid(row.player_id) ? bigBallsIdentity('player', row.player_id) : null;
    const statLine = Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, row[field] ?? null]));
    const minutes = minutesOf(row);
    const identityStatus = !identity ? 'missing_or_invalid' : identities.get(row.player_id) !== 1 ? 'duplicate' :
      row.team_id != null && row.team_id !== sides[side].nativeId ? 'team_conflict' : 'unique';
    const statsComplete = Object.values(statLine).every(count);
    return {
      player: identity, team: sides[side], side, identityStatus, participation: minutes.status,
      minutes, stats: statLine, statsComplete, sourceRef: source.sourceRef, originalBoxRow: row
    };
  }));
  return { source, metadata: meta, players };
}

function kickoffChronology(match, sourceRef) {
  requireEvidence(validDay(match.game_date) && match.time_precision === 'timestamp',
    'Incomplete provider chronology for ' + match.match_id);
  utcTime(match.kickoff_utc);
  return {
    orderingBasis: 'provider_reported_nba_local_game_date',
    nbaLocalGameDate: match.game_date,
    providerKickoffUtc: match.kickoff_utc,
    kickoffPrecision: match.time_precision,
    sourceRef,
    actualTipOffUtc: null,
    verifiedPlayedUtcDay: null,
    independentChronologyVerified: false
  };
}

function checkBatchFiles(batchDirectory, remainingIds) {
  const expected = new Set(remainingIds.map(id => id + '.body'));
  const bodies = readdirSync(batchDirectory).filter(file => file.endsWith('.body'));
  requireEvidence(bodies.length === expected.size && bodies.every(file => expected.has(file)),
    'Unexpected, missing or duplicate batch box files');
}

export function normalizeBigBalls({ lookupStem, logStem, matchStem, firstBoxStem, batchDirectory, cutoffUtc = null }) {
  const lookup = readEvidence(lookupStem, '/v1/players?sport=basketball&league=nba&name=brunson', 'bigballs:lookup');
  const player = lookup.payload.data?.[0];
  requireEvidence(Array.isArray(lookup.payload.data) && lookup.payload.data.length === 1 &&
    lookup.payload.pagination?.total === 1 && lookup.payload.pagination.offset === 0 &&
    lookup.payload.meta?.has_more !== true && player?.name === 'Jalen Brunson' &&
    player.sport === 'basketball' && player.league_name === 'NBA' && player.team_name === 'New York Knicks',
  'Unexpected player lookup identity');
  bigBallsIdentity('player', player.id);
  bigBallsIdentity('team', player.team_id);
  const log = readEvidence(logStem, '/v1/players/' + player.id + '/gamelog?season=2026', 'bigballs:game-log');
  const matchPath = '/v1/matches?sport=basketball&league=nba&season=2026&team=' +
    player.team_id + '&type=REG&status=finished&limit=200&offset=0';
  const list = readEvidence(matchStem, matchPath, 'bigballs:match-list');
  const { data: matches, meta, pagination } = list.payload;
  const rows = log.payload.data;
  requireEvidence(Array.isArray(rows) && rows.length === 20 && Array.isArray(matches) && matches.length === rows.length &&
    pagination?.offset === 0 && pagination.limit === 200 && pagination.total === matches.length &&
    meta?.has_more !== true && pagination.has_more !== true &&
    meta?.source_precedence?.key === 'canonical_game_id' && typeof meta.source_precedence.rule === 'string',
  'Incomplete game-log or match-list evidence');

  const firstUrl = JSON.parse(readFileSync(firstBoxStem + '.json', 'utf8')).requestUrl;
  const firstMatch = matches.find(match => firstUrl === origin + '/v1/nba/games/' + match.match_id + '/box');
  requireEvidence(firstMatch, 'First box URL does not identify a retained match');
  return normalizeHistory({ player, lookup, log, list, cutoffUtc, season: 2026,
    verifyMatches: ids => checkBatchFiles(batchDirectory, ids.filter(id => id !== firstMatch.match_id)),
    readBox: id => readEvidence(id === firstMatch.match_id ? firstBoxStem : join(batchDirectory, id),
      '/v1/nba/games/' + id + '/box', 'bigballs:box:' + id) });
}

// The backend supplies separately validated source bytes, then uses the same
// identity, chronology, box and game-log joins as the retained CLI.
export function normalizeHistory({ player, lookup, log, list, readBox, cutoffUtc, season, exact = true, verifyMatches = () => {} }) {
  const subject = bigBallsIdentity('player', player.id);
  const teamScope = bigBallsIdentity('team', player.team_id);
  const rows = log.payload.data;
  const { data: matches, meta } = list.payload;
  const sources = [lookup.source, log.source, list.source];
  const ids = new Set();
  const byOpponent = new Map();
  for (const match of matches) {
    const id = match.match_id;
    requireEvidence(validUuid(id) && match.id === id && !ids.has(id) && match.sport === 'basketball' &&
      match.league === 'NBA' && match.status === 'finished' && match.season === season &&
      match.season_type === 'Regular Season', 'Duplicate or conflicting match identity, season, phase or status');
    ids.add(id);
    const sides = Object.fromEntries(sideNames.map(side => [side, bigBallsIdentity('team', match[side]?.id)]));
    requireEvidence(sides.home.nativeId !== sides.away.nativeId &&
      Object.values(sides).some(team => team.nativeId === teamScope.nativeId), 'Conflicting match team identities');
    const side = sides.home.nativeId === teamScope.nativeId ? 'home' : 'away';
    const opponent = match[side === 'home' ? 'away' : 'home'];
    const key = match.game_date + '|' + opponent.short_name;
    requireEvidence(!byOpponent.has(key), 'Ambiguous match date and opponent');
    byOpponent.set(key, { match, sides, side, opponent, chronology: kickoffChronology(match, list.source.sourceRef) });
  }

  verifyMatches([...ids]);
  const appearances = rows.map(row => {
    const key = row.date + '|' + row.abbr;
    const entry = byOpponent.get(key);
    requireEvidence(entry && row.opponent === entry.opponent.name && row.postseason === false &&
      count(row.min_played) && row.min_played > 0 && Object.values(logFields).every(field => count(row[field])),
    'Duplicate, incomplete or conflicting game-log appearance');
    byOpponent.delete(key);
    const { match, side, sides, chronology } = entry;
    const box = parseBox(readBox(match.match_id), match, sides);
    requireEvidence(box.source.observedByEpochMs > utcTime(chronology.providerKickoffUtc),
      'Box retrieval does not follow the provider kickoff for ' + match.match_id);
    sources.push(box.source);
    const candidates = box.players.filter(person => person.player?.nativeId === subject.nativeId ||
      person.originalBoxRow.name === player.name);
    const person = candidates[0];
    requireEvidence(candidates.length === 1 && person.player?.nativeId === subject.nativeId &&
      (person.originalBoxRow.name == null || person.originalBoxRow.name === player.name) &&
      person.identityStatus === 'unique' && person.side === side && person.participation === 'played' &&
      person.statsComplete && person.minutes.wholeMinutes === row.min_played &&
      Object.entries(logFields).every(([stat, field]) => person.stats[stat] === row[field]),
    'Subject box identity, participation or statistics conflict for ' + match.match_id);

    return {
      match: bigBallsIdentity('match', match.match_id), teams: sides, subjectAppearance: person,
      seasonStartingYear: match.season, seasonEndingYear: match.season + 1,
      phase: 'regular', providerStatus: match.status, chronology,
      providerScore: match.score ?? null,
      observedCompletionUpperBound: { retrievedAtUtc: box.source.retrievedAtUtc,
        observedByEpochMs: box.source.observedByEpochMs, sourceRef: box.source.sourceRef },
      joinedEvidenceObservedByEpochMs: Math.max(...[lookup.source, log.source, list.source, box.source]
        .map(source => source.observedByEpochMs)),
      originalGameLogRow: row, providerBoxMetadata: box.metadata, boxPlayers: box.players,
      sourceRefs: [lookup.source.sourceRef, log.source.sourceRef, list.source.sourceRef, box.source.sourceRef],
      strictEligibility: { eligible: false, blockers: ['unverified_played_utc_day', 'unverified_espn_identity_mapping'] }
    };
  }).sort((a, b) => a.chronology.nbaLocalGameDate.localeCompare(b.chronology.nbaLocalGameDate));
  requireEvidence(!exact || byOpponent.size === 0, 'Unmatched retained games');
  if (cutoffUtc !== null) utcTime(cutoffUtc);
  // A sub-millisecond cutoff must not be rounded forward into eligibility.
  const conservativeCutoff = cutoffUtc === null ? null : Date.parse(cutoffUtc);
  const admitted = appearances.filter(row => conservativeCutoff === null ||
    row.joinedEvidenceObservedByEpochMs < conservativeCutoff);
  if (conservativeCutoff !== null) {
    for (const row of appearances) {
      if (row.joinedEvidenceObservedByEpochMs >= conservativeCutoff) {
        row.strictEligibility.blockers.push('snapshot_not_observed_before_cutoff');
      }
    }
  }
  const report = describe(admitted, appearances.length, cutoffUtc);
  const includedSources = new Set(admitted.flatMap(row => row.sourceRefs));
  return {
    dataset: { schemaVersion: 1, purpose: 'provider_native_descriptive_only', subject,
      cutoffUtc, sourcePrecedence: meta.source_precedence,
      sources: sources.filter(source => includedSources.has(source.sourceRef)), appearances: admitted },
    report: { ...report, excludedByCutoff: appearances.filter(row => !admitted.includes(row))
      .map(row => ({ match: row.match, strictEligibility: row.strictEligibility })) }
  };
}

function describe(appearances, verifiedCount, cutoffUtc) {
  const others = appearances.flatMap(row => row.boxPlayers.filter(person =>
    person.player?.key !== row.subjectAppearance.player.key));
  const reusable = others.filter(row => row.identityStatus === 'unique' &&
    row.participation === 'played' && row.statsComplete);
  const group = (rows, key) => {
    const counts = {};
    for (const row of rows) counts[row[key]] = (counts[row[key]] ?? 0) + 1;
    return counts;
  };
  const average = values => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  const subjects = appearances.map(row => row.subjectAppearance);
  return {
    cutoffUtc, verifiedAppearances: verifiedCount, descriptiveAppearances: appearances.length,
    strictEligibleAppearances: 0,
    strictEligibility: appearances.map(row => ({ match: row.match, ...row.strictEligibility })),
    descriptiveMeans: { ...Object.fromEntries(Object.keys(fields).map(stat =>
      [stat, average(subjects.map(row => row.stats[stat]))])),
    providerWholeMinutes: average(subjects.map(row => row.minutes.wholeMinutes)) },
    subjectMinutesPrecision: group(subjects.map(row => row.minutes), 'precision'),
    repeatedProviderGameDates: appearances.map(row => row.chronology.nbaLocalGameDate)
      .filter((day, index, dates) => dates.indexOf(day) !== index),
    differingKickoffUtcDays: appearances.filter(row =>
      row.chronology.nbaLocalGameDate !== row.chronology.providerKickoffUtc.slice(0, 10)).length,
    reportedPlayerRows: subjects.length + others.length,
    unassignedPlayerRows: appearances.reduce((sum, row) => sum + row.providerBoxMetadata.players_unassigned, 0),
    boxesWithReportedRevisions: appearances.filter(row => row.providerBoxMetadata.box_rows_revised > 0)
      .map(row => ({ match: row.match, revisedRows: row.providerBoxMetadata.box_rows_revised })),
    otherPlayers: {
      rows: others.length, identity: group(others, 'identityStatus'), participation: group(others, 'participation'),
      completeCountingStats: others.filter(row => row.statsComplete).length,
      descriptiveCandidates: reusable.length,
      uniqueDescriptivePlayers: new Set(reusable.map(row => row.player.key)).size
    }
  };
}

function privateOutputParent(outDirectory) {
  const parent = realpathSync(dirname(resolve(outDirectory)));
  for (let cursor = parent; ; cursor = dirname(cursor)) {
    requireEvidence(!existsSync(join(cursor, '.git')), 'Private output must be outside Git worktrees');
    if (dirname(cursor) === cursor) break;
  }
  return join(parent, basename(resolve(outDirectory)));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [lookupStem, logStem, matchStem, firstBoxStem, batchDirectory, outDirectory, cutoffUtc, ...extra] = process.argv.slice(2);
    requireEvidence(outDirectory && extra.length === 0,
      'Usage: node tools/bigballs-history.mjs LOOKUP_STEM LOG_STEM MATCH_STEM FIRST_BOX_STEM BATCH_DIR OUTPUT_DIR [CUTOFF_UTC]');
    const path = privateOutputParent(outDirectory);
    const { dataset, report } = normalizeBigBalls({ lookupStem, logStem, matchStem, firstBoxStem, batchDirectory, cutoffUtc });
    mkdirSync(path, { mode: 0o700 });
    for (const [file, value] of [['dataset.json', dataset], ['report.json', report]]) {
      writeFileSync(join(path, file), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
