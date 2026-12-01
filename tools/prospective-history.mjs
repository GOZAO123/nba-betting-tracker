import { trainingFor } from '../chronological-evaluation.mjs';
import { buildPlayerStatisticalFeatures } from '../player-statistical-features.mjs';

const DAY = 86400000;
const MARKETS = ['PTS', 'REB', 'AST', '3PT'];
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
const ref = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const dayOf = value => value - value % DAY;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const boundKind = 'historical_completion_bound_v1';

function isBoundEvidence(row) {
  return row?.event?.timingKind !== undefined || row?.observation?.kind === 'archived_final_snapshot';
}

function admit(row, target, datasetKind) {
  const { event, result, observation } = row;
  if (event?.timingKind !== boundKind || observation?.kind !== 'archived_final_snapshot' ||
      observation.datasetKind !== datasetKind || !ref(observation.sourceRef) ||
      typeof observation.rawSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(observation.rawSha256) ||
      observation.availableAt != null || event.finalAt != null || Object.hasOwn(event, 'startAt')) {
    return 'invalid_snapshot_provenance';
  }
  if (!id(event.id) || event.id === target.eventId || result?.eventId === target.eventId ||
      event.season !== target.season || event.phase !== target.phase) return 'outside_scope_or_target';
  const observedAt = observation.observedAt;
  const completedByAt = event.completedByAt ?? observedAt;
  if (!time(observedAt) || !time(completedByAt) || completedByAt > observedAt) return 'invalid_completion_bound';
  if (observedAt >= target.cutoff) return 'snapshot_at_or_after_cutoff';
  if (event.scheduleStatus !== 'confirmed') return 'unresolved_schedule';
  if (event.status !== 'final' || result?.status !== 'final') return 'unverified_final';
  if (result.eventId !== event.id || result.athleteId !== target.athleteId || !Array.isArray(event.teamIds) ||
      event.teamIds.length !== 2 || !event.teamIds.every(id) ||
      event.teamIds[0] === event.teamIds[1] || !event.teamIds.includes(result.teamId)) return 'identity_mismatch';
  if (result.participation !== 'played') return 'unverified_played';
  const stats = result.stats;
  if (!MARKETS.every(key => Number.isSafeInteger(stats?.[key]) && stats[key] >= 0) ||
      !Number.isFinite(stats?.MIN) || stats.MIN < 1 / 60 || stats.MIN > 60) return 'invalid_player_statistics';

  const { actualStartAt, scheduledStartAt, playedOnUtcDate, chronologySourceRef } = event;
  const day = typeof playedOnUtcDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(playedOnUtcDate)
    ? Date.parse(playedOnUtcDate + 'T00:00:00Z') : NaN;
  if (!time(day) || new Date(day).toISOString().slice(0, 10) !== playedOnUtcDate || !ref(chronologySourceRef) ||
      (scheduledStartAt !== null && (!time(scheduledStartAt) || dayOf(scheduledStartAt) !== day || scheduledStartAt >= observedAt)) ||
      (actualStartAt !== null && (!time(actualStartAt) || dayOf(actualStartAt) !== day || actualStartAt >= completedByAt)) ||
      day >= completedByAt) return 'invalid_historical_chronology';
  if (event.completedByAt != null && event.completedByAt < observedAt && !ref(event.completionBoundSourceRef)) {
    return 'invalid_completion_bound';
  }

  // The feature engine's date key is an ordering coordinate. The verified UTC day
  // is used only when there is no competing appearance on that day.
  const date = actualStartAt ?? day;
  const opponentId = event.teamIds.find(team => team !== result.teamId);
  const appearance = {
    id: event.id, date, athleteId: result.athleteId, teamId: result.teamId, opponentId,
    season: event.season, phase: event.phase,
    venue: event.neutral === true ? 'neutral' : event.teamIds.includes(event.homeTeamId)
      ? result.teamId === event.homeTeamId ? 'home' : 'away' : null,
    completed: true, completedAt: observedAt, played: true,
    stats: Object.fromEntries([...MARKETS, 'MIN'].map(key => [key, stats[key]]))
  };
  return {
    appearance, uncertainDay: actualStartAt === null,
    signature: JSON.stringify([actualStartAt, scheduledStartAt, day, result.teamId, opponentId, appearance.venue, appearance.stats]),
    provenance: {
      id: event.id, timingKind: boundKind, actualStartAt, scheduledStartAt, playedOnUtcDate,
      chronologySourceRef, completedByAt, completionBoundSourceRef: event.completedByAt != null && completedByAt < observedAt
        ? event.completionBoundSourceRef : observation.sourceRef,
      observedAt, sourceRef: observation.sourceRef, rawSha256: observation.rawSha256
    }
  };
}

export function prospectiveTraining(target, history, datasetKind) {
  const legacy = [];
  const bound = [];
  for (const row of history) (isBoundEvidence(row) ? bound : legacy).push(row);
  const base = trainingFor(target, {
    evidenceMode: 'strict_point_in_time', seasons: [target.season], phase: target.phase
  }, legacy, new Map());
  if (!bound.length) return base;

  const rejected = new Map();
  const count = reason => rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
  const groups = new Map();
  for (const row of bound) {
    const entry = admit(row, target, datasetKind);
    if (typeof entry === 'string') {
      count(entry);
      if (['invalid_snapshot_provenance', 'outside_scope_or_target'].includes(entry)) continue;
    }
    const eventId = row.event?.id;
    const observedAt = row.observation?.observedAt;
    if (!id(eventId) || !time(observedAt) || observedAt >= target.cutoff ||
        row.observation.kind !== 'archived_final_snapshot' || row.observation.datasetKind !== datasetKind) continue;
    if (!groups.has(eventId)) groups.set(eventId, []);
    groups.get(eventId).push(entry);
  }

  const exactProvenance = new Map(base.audit.provenance.map(row => [row.id, row]));
  const conflicted = new Set(base.audit.adapterQuality.strictConflictingEventIds);
  const completionBound = [];
  for (const [eventId, entries] of groups) {
    const eligible = entries.filter(entry => typeof entry !== 'string');
    // Leave cross-contract duplicates out unless a future version defines a merge rule.
    if (exactProvenance.has(eventId) || (eligible.length && entries.some(entry => entry.signature !== eligible[0].signature))) {
      conflicted.add(eventId);
      continue;
    }
    if (!eligible.length) continue;
    eligible.sort((a, b) => a.provenance.observedAt - b.provenance.observedAt ||
      compare(JSON.stringify(a.provenance), JSON.stringify(b.provenance)));
    completionBound.push(eligible[0]);
  }
  const combined = [...base.appearances.map(appearance => ({
    appearance, uncertainDay: false, provenance: exactProvenance.get(appearance.id)
  })), ...completionBound].filter(entry => !conflicted.has(entry.appearance.id));
  const dayCounts = new Map();
  const instantCounts = new Map();
  for (const { appearance } of combined) {
    const day = dayOf(appearance.date);
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
    instantCounts.set(appearance.date, (instantCounts.get(appearance.date) ?? 0) + 1);
  }
  const ambiguousDays = new Set(combined.filter(entry =>
    entry.uncertainDay && dayCounts.get(dayOf(entry.appearance.date)) > 1).map(entry => dayOf(entry.appearance.date)));
  const ambiguousInstants = new Set(completionBound.filter(({ appearance }) => instantCounts.get(appearance.date) > 1)
    .map(({ appearance }) => appearance.date));
  const ambiguousEventIds = [];
  const ordered = combined.filter(entry => {
    if (!ambiguousDays.has(dayOf(entry.appearance.date)) && !ambiguousInstants.has(entry.appearance.date)) return true;
    ambiguousEventIds.push(entry.appearance.id);
    return false;
  }).sort((a, b) => a.appearance.date - b.appearance.date || compare(a.appearance.id, b.appearance.id));
  const appearances = ordered.map(entry => entry.appearance);

  return {
    appearances,
    profileForLines: lines => buildPlayerStatisticalFeatures({
      appearances, cutoff: target.cutoff, athleteId: target.athleteId, season: target.season, lines
    }),
    audit: {
      provenance: ordered.map(entry => entry.provenance),
      adapterQuality: {
        ...base.audit.adapterQuality,
        completionBound: {
          suppliedRows: bound.length,
          admittedRows: ordered.filter(entry => entry.provenance.timingKind === boundKind).length,
          rejectedRowsByReason: Object.fromEntries([...rejected].sort(([a], [b]) => compare(a, b))),
          conflictingEventIds: [...conflicted].sort(),
          ambiguousEventIds: ambiguousEventIds.sort()
        }
      }
    }
  };
}
