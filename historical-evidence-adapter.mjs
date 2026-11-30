const ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const STAT_FIELDS = ['PTS', 'REB', 'AST', '3PT', 'MIN', 'PR', 'PA', 'RA', 'PRA'];
const PHASES = ['regular', 'postseason', 'preseason', 'play-in'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && ID.test(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const isSeason = value => Number.isInteger(value) && value >= 1947 && value <= 9999;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function readStats(stats) {
  if (stats == null) return { stats: null, invalidStatValues: 0 };
  if (!isObject(stats)) return null;
  const fields = [];
  let invalidStatValues = 0;
  for (const field of STAT_FIELDS) {
    const value = stats[field];
    if (value === undefined) continue;
    const valid = value === null || (field === 'MIN'
      ? Number.isFinite(value) && value >= 1 / 60 && value <= 60
      : Number.isSafeInteger(value) && value >= 0);
    if (!valid) invalidStatValues++;
    const scalar = value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
    fields.push([field, scalar ? value : null]);
  }
  return { stats: Object.fromEntries(fields), invalidStatValues };
}

function classify(source, scope) {
  const event = source?.event;
  const result = source?.result;
  const observation = source?.observation;
  if (!isId(event?.id) || !isTime(event.startAt)) return { reason: 'invalid_event' };
  if (event.startAt >= scope.cutoff) return { reason: 'start_at_or_after_cutoff' };
  if (event.phase !== scope.phase) return { reason: 'outside_phase' };
  if (!isSeason(event.season)) return { reason: 'invalid_season' };
  if (event.status === 'postponed') return { reason: 'postponed' };
  if (event.status !== 'final' || result?.status !== 'final') return { reason: 'unverified_final' };

  const finalAt = event.finalAt ?? null;
  const observedAt = observation?.observedAt ?? null;
  const availableAt = observation?.availableAt ?? null;
  if ((finalAt !== null && (!isTime(finalAt) || finalAt < event.startAt)) ||
      (observedAt !== null && (!isTime(observedAt) || observedAt < (finalAt ?? event.startAt))) ||
      (availableAt !== null && (!isTime(availableAt) || availableAt < (finalAt ?? event.startAt) ||
        (observedAt !== null && availableAt > observedAt)))) return { reason: 'invalid_timing' };

  const archived = observation?.kind === 'archived_snapshot' && observedAt !== null;
  if (finalAt !== null && finalAt >= scope.cutoff) return { reason: 'final_at_or_after_cutoff' };
  if (archived && observedAt >= scope.cutoff) return { reason: 'snapshot_at_or_after_cutoff' };
  const retrospectiveConflict = observation?.kind === 'retrospective_download' && finalAt !== null &&
    (availableAt === null || availableAt < scope.cutoff);
  if (result.eventId !== event.id || result.athleteId !== scope.athleteId ||
      !isId(result.teamId) || !Array.isArray(event.teamIds) ||
      event.teamIds.length !== 2 || !event.teamIds.every(isId) ||
      event.teamIds[0] === event.teamIds[1] || !event.teamIds.includes(result.teamId)) {
    return {
      reason: 'identity_mismatch', conflictId: archived ? event.id : null,
      retrospectiveConflictIds: retrospectiveConflict ? [event.id, result.eventId].filter(isId) : []
    };
  }

  if (!['played', 'dnp'].includes(result.participation)) return { reason: 'unverified_participation' };
  const parsed = readStats(result.stats);
  if (!parsed) return { reason: 'invalid_stats' };
  if (result.participation === 'dnp' && Object.values(parsed.stats ?? {}).some(value => value !== null && value !== 0)) {
    return { reason: 'contradictory_dnp', conflictId: archived ? event.id : null,
      retrospectiveConflictIds: retrospectiveConflict ? [event.id] : [] };
  }
  const record = {
    id: event.id, date: event.startAt, athleteId: result.athleteId, teamId: result.teamId,
    opponentId: event.teamIds.find(id => id !== result.teamId), season: event.season, phase: event.phase,
    venue: event.neutral === true ? 'neutral'
      : event.teamIds.includes(event.homeTeamId) ? (result.teamId === event.homeTeamId ? 'home' : 'away') : null,
    completed: true, played: result.participation === 'played', stats: parsed.stats
  };
  return {
    kind: archived ? 'strict' : 'retrospective',
    record, finalAt, observedAt, availableAt, invalidStatValues: parsed.invalidStatValues
  };
}

function keepUnique(group, entry, conflicts, quality) {
  const id = entry.record.id;
  const existing = group.get(id);
  if (existing) {
    quality.duplicateRows++;
    const incompatibleFinals = existing.knownFinalAt !== null && entry.finalAt !== null &&
      existing.knownFinalAt !== entry.finalAt;
    if (incompatibleFinals || JSON.stringify(existing.record) !== JSON.stringify(entry.record)) {
      conflicts.add(id);
      return;
    }
  }
  const compareEvidence = (a, b) =>
    (a.observedAt ?? Infinity) - (b.observedAt ?? Infinity) ||
    (a.finalAt ?? Infinity) - (b.finalAt ?? Infinity) ||
    (a.availableAt ?? Infinity) - (b.availableAt ?? Infinity);
  const preferred = !existing || compareEvidence(entry, existing) < 0 ? entry : existing;
  group.set(id, { ...preferred, knownFinalAt: existing?.knownFinalAt ?? entry.finalAt });
}

export function adaptHistoricalEvidence({ evidence, cutoff, athleteId, teamId = null, season, phase }) {
  if (!Array.isArray(evidence) || !isTime(cutoff) || !isId(athleteId) ||
      (teamId !== null && !isId(teamId)) || !isSeason(season) || !PHASES.includes(phase)) {
    throw new TypeError('Expected evidence, cutoff in UTC milliseconds, athlete ID, season ending year and competition phase.');
  }
  const quality = { suppliedRows: evidence.length, duplicateRows: 0, invalidStatValues: 0 };
  const rejections = new Map();
  const strict = new Map();
  const retrospective = new Map();
  const strictConflicts = new Set();
  const retrospectiveConflicts = new Set();
  for (const source of evidence) {
    const entry = classify(source, { cutoff, athleteId, phase });
    if (entry.reason) {
      rejections.set(entry.reason, (rejections.get(entry.reason) ?? 0) + 1);
      if (entry.conflictId) strictConflicts.add(entry.conflictId);
      for (const id of entry.retrospectiveConflictIds ?? []) retrospectiveConflicts.add(id);
      continue;
    }
    quality.invalidStatValues += entry.invalidStatValues;
    if (entry.kind === 'strict') keepUnique(strict, entry, strictConflicts, quality);
    else keepUnique(retrospective, entry, retrospectiveConflicts, quality);
  }
  const select = (group, conflicts) => [...group.values()]
    .filter(({ record }) => !conflicts.has(record.id) && (teamId === null || teamId === record.teamId))
    .sort((a, b) => a.record.date - b.record.date || compare(a.record.id, b.record.id));
  const eligible = select(strict, strictConflicts);
  const retrospectiveOnly = select(retrospective, retrospectiveConflicts)
    .filter(({ record }) => !strict.has(record.id) && !strictConflicts.has(record.id));
  const provenance = ({ finalAt, observedAt, availableAt }) => ({ finalAt, observedAt, availableAt });
  return {
    schemaVersion: 1, phase,
    featureInput: {
      cutoff, athleteId, teamId, season,
      appearances: eligible.map(entry => ({
        ...entry.record,
        // The archived final snapshot itself certifies availability at this time.
        completedAt: entry.observedAt
      }))
    },
    strictProvenance: eligible.map(entry => ({ id: entry.record.id, ...provenance(entry) })),
    retrospectiveOnly: retrospectiveOnly.map(entry => ({
      classification: 'retrospective_only', record: entry.record, ...provenance(entry)
    })),
    dataQuality: {
      ...quality, rejectedRowsByReason: Object.fromEntries([...rejections].sort(([a], [b]) => compare(a, b))),
      strictConflictingEventIds: [...strictConflicts].sort(),
      retrospectiveConflictingEventIds: [...retrospectiveConflicts].sort(),
      strictRecords: eligible.length, retrospectiveOnlyRecords: retrospectiveOnly.length
    }
  };
}
