import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { evaluatePlayerProjections, keyOf, outcomeFor } from '../chronological-evaluation.mjs';
import { adaptHistoricalEvidence } from '../historical-evidence-adapter.mjs';
import { summarizeMarket } from '../chronological-evaluation-metrics.mjs';
import { bigBallsIdentity } from './bigballs-history.mjs';

const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const marketModels = ['M0', 'M1', 'M2', 'M3'];
const minuteModels = ['last5', 'last20', 'M3'];
const modes = ['strict_point_in_time', 'retrospective_chronological'];
const precedence = [
  'duplicate_conflict', 'outside_frozen_cohort', 'identity_unverified', 'missing_independent_timing',
  'source_integrity_conflict', 'source_integrity_unverified', 'invalid_history_evidence', 'revision_ambiguity', 'revision_unverified', 'outcome_unverified',
  'participation_unverified', 'did_not_play', 'history_not_available_at_cutoff',
  'insufficient_history', 'required_model_input_missing'
];
const defectReasons = new Set(['duplicate_conflict', 'revision_ambiguity', 'source_integrity_conflict', 'invalid_history_evidence']);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
const day = value => typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const canonical = value => JSON.stringify(value, (_key, item) => record(item)
  ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : finite(item));
function finite(value) {
  check(typeof value !== 'number' || Number.isFinite(value));
  return value;
}
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const check = (condition, code = 'INVALID_INPUT') => { if (!condition) throw new CohortError(code); };

class CohortError extends Error {
  constructor(code) { super(code); }
}

// Historical callers attest verified evidence in private custody. This utility checks
// linkage and chronology, but does not authenticate receipts or attest on their behalf.
function proofReasons(proof) {
  return [
    ...(proof?.identity === 'verified' ? [] : ['identity_unverified']),
    ...(proof?.integrity === 'verified' ? [] : ['source_integrity_unverified']),
    ...(proof?.revision === 'resolved' ? [] : [proof?.revision === 'ambiguous' ? 'revision_ambiguity' : 'revision_unverified'])
  ];
}

function protocolOf(input) {
  const { datasetKind, evidenceMode, phase, season, fromDay, holdoutDay, untilDay, thresholds } = input;
  check(['historical', 'synthetic'].includes(datasetKind) && modes.includes(evidenceMode) &&
    ['regular', 'postseason', 'preseason', 'play-in'].includes(phase) &&
    Number.isInteger(season) && season >= 1947 && season <= 9999 &&
    [fromDay, holdoutDay, untilDay].every(day) && fromDay < holdoutDay && holdoutDay < untilDay &&
    ['minPairs', 'minPlayers', 'minEvents'].every(key => Number.isSafeInteger(thresholds?.[key]) &&
      thresholds[key] >= (datasetKind === 'historical' ? { minPairs: 30, minPlayers: 10, minEvents: 10 }[key] : 1)));
  return {
    version: 2, datasetKind, evidenceMode, phase, season, fromDay, holdoutDay, untilDay,
    partitionClock: 'verified_event_local_calendar_day', historicalHoldout: 'retrospective_not_untouched',
    cutoffPolicy: 'explicit_pre_start', outcomePolicy: 'verified_final_played_v1',
    pointModelSet: 'point-v1', minuteModelSet: 'published_m3_and_independent_fixed_means_v2',
    minuteWindows: { last5: 5, last20: 20, M3: 'minutes-rate-v1', legacyM2: 'no_standalone_minutes_output' },
    pairing: 'common_eligible_targets_per_model_pair_per_period',
    revisionPolicy: 'per_target_as_of_quarantine_v1', evidenceTrust: 'independently_reviewed_private_evidence_required',
    thresholds: { minPairs: thresholds.minPairs, minPlayers: thresholds.minPlayers, minEvents: thresholds.minEvents },
    markets
  };
}

function candidateOf(row, datasetKind) {
  const native = row?.native;
  check(row?.datasetKind == null || row.datasetKind === datasetKind, 'MIXED_DATASET');
  for (const [kind, value] of [['match', native?.eventId], ['player', native?.athleteId], ['team', native?.teamId]]) {
    if (datasetKind === 'synthetic') check(id(value));
    else bigBallsIdentity(kind, value);
  }
  check(row.day == null || day(row.day));
  const evidence = row.targetEvidence;
  const target = evidence?.target;
  const binding = target && id(target.eventId) && id(target.athleteId) && id(target.teamId)
    ? { eventId: target.eventId, athleteId: target.athleteId, teamId: target.teamId,
        season: target.season ?? null, startAt: target.startAt ?? null, cutoff: target.cutoff ?? null,
        teamIds: Array.isArray(target.teamIds) ? [...target.teamIds].sort(compare) : [] } : null;
  return {
    native: { eventId: native.eventId, athleteId: native.athleteId, teamId: native.teamId },
    day: row.day ?? null, season: row.season ?? null,
    binding, identity: evidence?.proof?.identity === 'verified',
    integrity: evidence?.proof?.integrity === 'verified',
    revision: ['resolved', 'ambiguous'].includes(evidence?.proof?.revision) ? evidence.proof.revision : null,
    timing: evidence?.timing === 'qualified',
    crossProvider: evidence?.crossProvider === 'verified' ? 'verified' : evidence?.crossProvider === 'required' ? 'required' : 'native_only'
  };
}

function addBinding(index, reverse, native, canonicalId, conflicts) {
  if ((index.has(native) && index.get(native) !== canonicalId) ||
      (reverse.has(canonicalId) && reverse.get(canonicalId) !== native)) {
    conflicts.add(native);
    if (reverse.has(canonicalId)) conflicts.add(reverse.get(canonicalId));
  }
  index.set(native, canonicalId);
  reverse.set(canonicalId, native);
}

function buildFrozen(inventory) {
  const protocol = protocolOf(inventory);
  const reference = evaluatePlayerProjections({ protocol: evaluatorProtocol(protocol, []), historyByAthlete: {} });
  protocol.models = reference.models;
  protocol.modelFingerprint = digest(reference.models);
  check(Array.isArray(inventory.candidates));
  const grouped = new Map();
  for (const row of inventory.candidates) {
    const candidate = candidateOf(row, protocol.datasetKind);
    const key = keyOf(candidate.native);
    if (!grouped.has(key)) grouped.set(key, new Map());
    grouped.get(key).set(canonical(candidate), candidate);
  }
  const events = new Map();
  const people = new Map(), reversePeople = new Map(), matches = new Map(), reverseMatches = new Map();
  const teamIds = new Map(), reverseTeams = new Map();
  const personConflicts = new Set(), eventConflicts = new Set(), teamConflicts = new Set();
  for (const versions of grouped.values()) {
    for (const row of versions.values()) {
      if (!events.has(row.native.eventId)) {
        events.set(row.native.eventId, { days: new Set(), starts: new Set(), seasons: new Set(), teams: new Set(), boundTeams: new Set() });
      }
      const event = events.get(row.native.eventId);
      if (row.day) event.days.add(row.day);
      if (row.season !== null) event.seasons.add(row.season);
      event.teams.add(row.native.teamId);
      if (!row.binding || !row.identity || row.crossProvider === 'required') continue;
      if (row.timing && time(row.binding.startAt)) event.starts.add(row.binding.startAt);
      if (row.binding.teamIds.length === 2) event.boundTeams.add(canonical(row.binding.teamIds));
      addBinding(people, reversePeople, row.native.athleteId, row.binding.athleteId, personConflicts);
      addBinding(matches, reverseMatches, row.native.eventId, row.binding.eventId, eventConflicts);
      addBinding(teamIds, reverseTeams, row.native.teamId, row.binding.teamId, teamConflicts);
    }
  }
  const rows = [...grouped].sort(([a], [b]) => compare(a, b)).map(([key, versions]) => {
    const variants = [...versions.values()].sort((a, b) => compare(canonical(a), canonical(b)));
    const row = variants[0];
    const event = events.get(row.native.eventId);
    const eventConflict = event.days.size > 1 || event.starts.size > 1 || event.seasons.size > 1 ||
      event.teams.size > 2 || event.boundTeams.size > 1 || eventConflicts.has(row.native.eventId);
    const reasons = [];
    if (versions.size > 1 || eventConflict || personConflicts.has(row.native.athleteId) ||
        teamConflicts.has(row.native.teamId)) reasons.push('duplicate_conflict');
    const eventDay = event.days.size === 1 ? [...event.days][0] : null;
    const period = eventDay === null || eventDay < protocol.fromDay || eventDay >= protocol.untilDay ? 'unassigned'
      : eventDay < protocol.holdoutDay ? 'development' : 'holdout';
    if ((eventDay !== null && period === 'unassigned') || row.season !== protocol.season) {
      reasons.push('outside_frozen_cohort');
    }
    const target = row.binding;
    if (!target || !row.identity || row.crossProvider === 'required' || target.teamIds.length !== 2 ||
        !target.teamIds.every(id) || unique(target.teamIds) !== 2 || !target.teamIds.includes(target.teamId) ||
        (row.crossProvider === 'native_only' && target &&
          (keyOf(target) !== keyOf(row.native) || target.teamId !== row.native.teamId))) reasons.push('identity_unverified');
    if (!eventDay || !row.timing || !target || !time(target.startAt) || !time(target.cutoff) ||
        target.cutoff >= target.startAt || target.season !== row.season) reasons.push('missing_independent_timing');
    reasons.push(...proofReasons({ identity: 'verified', integrity: row.integrity ? 'verified' : null,
      revision: row.revision }));
    return { key, native: row.native, target, day: eventDay, period, variants, reasons };
  });
  const fingerprint = digest({ protocol, rawRows: inventory.candidates.length, rows: rows.map(({ variants }) => variants) });
  return { protocol, rows, fingerprint, rawRows: inventory.candidates.length };
}

const unique = rows => new Set(rows).size;
function coverage(rows) {
  const dates = rows.map(row => row.day).filter(Boolean).sort(compare);
  return { targets: rows.length, players: unique(rows.map(row => row.native.athleteId)),
    games: unique(rows.map(row => row.native.eventId)), firstDay: dates[0] ?? null, lastDay: dates.at(-1) ?? null };
}

function freezeSummary(frozen) {
  const development = coverage(frozen.rows.filter(row => row.period === 'development'));
  const holdout = coverage(frozen.rows.filter(row => row.period === 'holdout'));
  return {
    protocol: frozen.protocol, protocolSha256: digest(frozen.protocol), cohortSha256: frozen.fingerprint,
    rawSuppliedRows: frozen.rawRows, ...coverage(frozen.rows), development, holdout,
    splitStatus: development.games && holdout.games ? 'calendar_partitions_frozen' : 'no_meaningful_calendar_split'
  };
}

function indexProofs(entries) {
  check(Array.isArray(entries));
  const indexed = new Map();
  for (const wrapper of entries) {
    check(id(wrapper?.eventId) && id(wrapper.athleteId) && Array.isArray(wrapper.evidence));
    const key = keyOf(wrapper);
    check(!indexed.has(key), 'DUPLICATE_OUTCOME_ENVELOPE');
    indexed.set(key, wrapper.evidence);
  }
  return indexed;
}

function readMinute(wrapper) {
  const value = wrapper?.row?.result?.stats?.MIN;
  if (!Number.isFinite(value) || value < 1 / 60 || value > 60) return null;
  if (wrapper.minutesPrecision === 'whole_minutes' && Number.isInteger(value)) return { value, precision: 'whole_minutes' };
  const seconds = wrapper.exactSeconds;
  if (wrapper.minutesPrecision === 'exact_seconds' && Number.isInteger(seconds) &&
      seconds >= 1 && seconds <= 3600 && value === seconds / 60) return { value, precision: 'exact_seconds' };
  return null;
}

function minutesOutcome(wrappers, reasons) {
  if (!wrappers.length) return null;
  const values = wrappers.map(readMinute);
  if (values.every(value => !value)) {
    reasons.add('required_model_input_missing');
    return null;
  }
  if (values.some(value => !value) || new Set(values.map(value => canonical(value))).size !== 1) {
    reasons.add('revision_ambiguity');
    return null;
  }
  return values[0];
}

function minutesForecasts(result, approved) {
  const publishedM3Ids = [...result.challenger.featureCoverage.precedingEventIds,
    ...result.challenger.featureCoverage.recentEventIds];
  const playedHistoryIds = result.training.records.filter(row => row.played)
    .sort((a, b) => a.date - b.date || compare(a.id, b.id)).map(row => row.id);
  const evidence = new Map(result.training.records.map(row => [row.id, row.stats?.MIN]));
  const minuteProof = new Map();
  const provenanceById = new Map(result.training.provenance.map(entry => [entry.id, entry]));
  for (const wrapper of approved) {
    const eventId = wrapper.row?.event?.id;
    const observed = wrapper.row?.observation?.observedAt;
    const provenance = provenanceById.get(eventId);
    // Precision from a later revision cannot annotate a point-in-time input.
    if (!provenance || provenance.observedAt !== (observed ?? null) ||
        provenance.availableAt !== (wrapper.row?.observation?.availableAt ?? null) ||
        provenance.finalAt !== (wrapper.row?.event?.finalAt ?? null)) continue;
    const value = readMinute(wrapper);
    const list = minuteProof.get(eventId) ?? [];
    list.push(value);
    minuteProof.set(eventId, list);
  }
  const minuteOf = eventId => {
    const entries = minuteProof.get(eventId);
    if (!entries?.length || entries.some(v => !v) || new Set(entries.map(canonical)).size !== 1 ||
        entries[0].value !== evidence.get(eventId)) return null;
    return entries[0];
  };
  const mean = size => {
    const selected = playedHistoryIds.slice(-size).map(minuteOf);
    if (selected.length !== size || selected.some(value => !value)) return null;
    return selected.reduce((sum, row) => sum + row.value, 0) / size;
  };
  // M3 is the existing projected-minutes value. Require known precision for every
  // nonmissing minute it can use, without changing its feature inputs.
  const precisionKnown = publishedM3Ids.every(eventId => !Number.isFinite(evidence.get(eventId)) || minuteOf(eventId));
  return {
    last5: mean(5), last20: mean(20),
    M3: precisionKnown ? result.challenger.minutes.expectedMinutes : null
  };
}

function evidenceFingerprint(wrapper) {
  return digest({
    row: wrapper?.row ?? null, minutesPrecision: wrapper?.minutesPrecision ?? null,
    exactSeconds: wrapper?.exactSeconds ?? null
  });
}

function evidenceIssues(wrapper, datasetKind) {
  check(wrapper?.datasetKind == null || wrapper.datasetKind === datasetKind, 'MIXED_DATASET');
  // A digest checks the bound fields, never who supplied or verified them.
  const reasons = proofReasons({ ...wrapper?.proof, revision: 'resolved' });
  if (datasetKind === 'historical' && wrapper?.proof?.chronology !== 'verified') {
    reasons.push('missing_independent_timing');
  }
  if (datasetKind === 'historical' && wrapper?.proof?.evidenceSha256 !== evidenceFingerprint(wrapper)) {
    reasons.push(wrapper?.proof?.evidenceSha256 ? 'source_integrity_conflict' : 'source_integrity_unverified');
  }
  return reasons;
}

function reviewedReplacement(wrapper, entries) {
  const proof = wrapper?.proof;
  if (proof?.revision !== 'superseded' || proof.revisionDecision !== 'verified') return false;
  const subject = wrapper.row.result;
  return entries.some(({ wrapper: replacement }) => replacement.row.event?.id === wrapper.row.event?.id &&
    replacement.row.result?.eventId === subject?.eventId && replacement.row.result?.athleteId === subject?.athleteId &&
    replacement.row.result?.teamId === subject?.teamId && evidenceFingerprint(replacement) === proof.supersededBySha256);
}

function selectRevisions(entries, reasons, later = []) {
  const resolved = entry => !entry.issues.length && entry.wrapper.proof?.revision === 'resolved';
  const deferred = later.filter(resolved);
  const eligible = entries.filter(entry => resolved(entry) ||
    (!entry.issues.length && reviewedReplacement(entry.wrapper, deferred)));
  const selected = new Set(eligible);
  const blocked = new Set();
  for (const entry of entries) {
    if (selected.has(entry) || (!entry.issues.length && reviewedReplacement(entry.wrapper, eligible))) continue;
    const revision = entry.wrapper?.proof?.revision;
    const reason = revision === 'ambiguous' || revision === 'superseded' ? 'revision_ambiguity' : 'revision_unverified';
    (entry.issues.length ? entry.issues : [reason]).forEach(issue => reasons.add(issue));
    entry.keys.forEach(key => blocked.add(key));
  }
  return eligible.filter(entry => {
    if (!entry.keys.some(key => blocked.has(key))) return true;
    reasons.add('revision_ambiguity');
    return false;
  }).map(entry => entry.wrapper);
}

function publishedHistoryIssues(row, target, config, knownEvents) {
  const event = row.event;
  const known = knownEvents.get(event?.id);
  if (event?.phase !== config.phase || event.season !== target.season ||
      (known && (known.startAt !== event.startAt || known.season !== event.season ||
        !Array.isArray(event.teamIds) || known.teamIds.some(team => !event.teamIds.includes(team))))) {
    return ['identity_unverified'];
  }
  const strict = config.evidenceMode === 'strict_point_in_time';
  if (!strict && (row.observation?.kind !== 'retrospective_download' || !time(event.finalAt))) {
    return ['history_not_available_at_cutoff'];
  }
  // Detect relevant invalid copies before the shared adapter can discard them.
  // The evaluator still decides among the admitted copies and reports conflicts.
  const adapter = adaptHistoricalEvidence({
    evidence: [row], cutoff: target.cutoff, athleteId: target.athleteId,
    season: target.season, phase: config.phase
  });
  const quality = adapter.dataQuality;
  const rejected = quality.rejectedRowsByReason;
  if (rejected.identity_mismatch) return ['identity_unverified'];
  if (rejected.unverified_participation) return ['participation_unverified'];
  if (rejected.contradictory_dnp) return ['revision_ambiguity'];
  if (rejected.unverified_final) return ['outcome_unverified'];
  if (rejected.invalid_stats) return ['invalid_history_evidence'];
  return (strict ? quality.strictRecords : quality.retrospectiveOnlyRecords) ? [] : ['history_not_available_at_cutoff'];
}

function hasVerifiedLaterBound(wrapper, target, config, issues) {
  if (issues.length || wrapper.proof?.chronology !== 'verified') return false;
  const { event, observation } = wrapper.row;
  const start = event?.startAt;
  const finalAt = event?.finalAt;
  if (!time(start) || (finalAt != null && (!time(finalAt) || finalAt < start))) return false;
  const observed = observation?.observedAt;
  const available = observation?.availableAt;
  const lower = finalAt ?? start;
  if ((observed != null && (!time(observed) || observed < lower)) ||
      (available != null && (!time(available) || available < lower || (time(observed) && available > observed)))) return false;
  // A changed claimed event start/final time alone is not proof that a competing
  // revision was late. Use the reviewed observation/availability bounds.
  if (time(available)) return available >= target.cutoff;
  return config.evidenceMode === 'strict_point_in_time' && time(observed) && observed >= target.cutoff;
}

function historyFor(evidence, target, reasons, config, knownEvents) {
  const wrappers = Object.hasOwn(evidence.historyByAthlete, target.athleteId)
    ? evidence.historyByAthlete[target.athleteId] : [];
  check(Array.isArray(wrappers));
  const links = wrapper => [wrapper?.row?.event?.id, wrapper?.row?.result?.eventId]
    .filter(key => id(key) && key !== target.eventId);
  const scope = event => event?.phase === config.phase && event.season === target.season;
  const anchors = new Set(wrappers.filter(wrapper => {
    const event = wrapper?.row?.event;
    return scope(event) && event.id !== target.eventId && time(event.startAt) && event.startAt < target.cutoff;
  }).flatMap(links));
  const relevant = [];
  const later = [];
  if (!wrappers.length) reasons.add('history_not_available_at_cutoff');
  for (const wrapper of wrappers) {
    const keys = links(wrapper).filter(key => anchors.has(key));
    if (!keys.length) {
      // Unrelated malformed rows cannot poison an athlete's history.
      if (scope(wrapper?.row?.event) && (wrapper.row.event.id === target.eventId ||
          wrapper.row.event.startAt >= target.cutoff)) reasons.add('history_not_available_at_cutoff');
      continue;
    }
    const issues = evidenceIssues(wrapper, config.datasetKind);
    if (hasVerifiedLaterBound(wrapper, target, config, issues)) {
      later.push({ keys, wrapper, issues });
      reasons.add('history_not_available_at_cutoff');
      continue;
    }
    issues.push(...publishedHistoryIssues(wrapper.row, target, config, knownEvents));
    relevant.push({ keys, wrapper, issues });
  }
  return selectRevisions(relevant, reasons, later);
}

function outcomeEvidence(wrappers, reasons, datasetKind) {
  if (!wrappers.length) reasons.add('outcome_unverified');
  return selectRevisions(wrappers.map(wrapper => {
    const row = wrapper?.row;
    const observed = row?.observation?.observedAt;
    const available = row?.observation?.availableAt;
    const lowerBound = row?.event?.finalAt ?? row?.event?.startAt;
    const needsObservation = datasetKind === 'historical' && !time(observed);
    const invalidTiming = (observed != null && (!time(observed) || observed < lowerBound)) ||
      (available != null && (!time(available) || available < lowerBound || (time(observed) && available > observed)));
    const issues = evidenceIssues(wrapper, datasetKind);
    if (!record(row) || needsObservation || invalidTiming) issues.push('outcome_unverified');
    return { keys: ['targetOutcome'], wrapper, issues };
  }), reasons);
}

function noteOutcome(actual, reasons) {
  if (actual.status === 'played') return;
  const reason = {
    identity_mismatch: 'identity_unverified', conflicting_result: 'revision_ambiguity',
    unverified_participation: 'participation_unverified', dnp: 'did_not_play'
  }[actual.status] ?? 'outcome_unverified';
  reasons.add(reason);
}

function noteHistory(audit, reasons) {
  const rejected = audit.adapterQuality.rejectedRowsByReason;
  if (audit.missingRetrospectiveCompletion || audit.separatelyScopedRetrospective ||
      audit.retrospectiveValuesKnownLate || rejected.snapshot_at_or_after_cutoff ||
      rejected.final_at_or_after_cutoff || rejected.start_at_or_after_cutoff || rejected.invalid_timing) {
    reasons.add('history_not_available_at_cutoff');
  }
  if (rejected.identity_mismatch || audit.excludedScopeOrTarget) reasons.add('identity_unverified');
  if (rejected.unverified_final) reasons.add('outcome_unverified');
  if (rejected.unverified_participation) reasons.add('participation_unverified');
  if (rejected.invalid_stat_values || rejected.invalid_stats || audit.adapterQuality.invalidStatValues) {
    reasons.add('required_model_input_missing');
  }
  if (audit.adapterQuality.strictConflictingEventIds.length ||
      audit.adapterQuality.retrospectiveConflictingEventIds.length) reasons.add('revision_ambiguity');
}

function evaluatorProtocol(config, targets) {
  return {
    schemaVersion: 1, modelSet: config.pointModelSet, evidenceMode: config.evidenceMode,
    datasetKind: config.datasetKind, phase: config.phase, seasons: [config.season], markets: config.markets,
    cutoffPolicy: config.cutoffPolicy, outcomePolicy: config.outcomePolicy,
    period: targets.length ? { from: Math.min(...targets.map(t => t.startAt)),
      until: Math.max(...targets.map(t => t.startAt)) + 1 } : { from: 0, until: 1 },
    targets: targets.map(({ teamIds: _teamIds, ...target }) => target), thresholds: { minPairs: config.thresholds.minPairs, minGroupPairs: config.thresholds.minPairs,
      minPlayers: config.thresholds.minPlayers, minTeams: 2 }
  };
}

function evaluateRows(frozen, evidence) {
  check(evidence?.datasetKind === frozen.protocol.datasetKind, 'MIXED_DATASET');
  check(record(evidence.historyByAthlete));
  const outcomeIndex = indexProofs(evidence.outcomes ?? []);
  const config = frozen.protocol;
  const knownEvents = new Map(frozen.rows.filter(row => !row.reasons.length)
    .map(row => [row.target.eventId, row.target]));
  const rows = frozen.rows.map(row => {
    const reasons = new Set(row.reasons);
    const target = row.target;
    if (reasons.size) {
      reasons.add('outcome_unverified');
      reasons.add('history_not_available_at_cutoff');
      return { ...row, reasons, eligibleTarget: false, played: false };
    }
    const approvedHistory = historyFor(evidence, target, reasons, config, knownEvents);
    const wrapped = outcomeEvidence(outcomeIndex.get(keyOf(target)) ?? [], reasons, config.datasetKind);
    const outcomeRows = wrapped.map(wrapper => wrapper.row);
    const actual = outcomeFor(outcomeRows, target, config.phase, new Set(target.teamIds));
    noteOutcome(actual, reasons);

    // Event decisions are scoped to this cutoff. A later target must not restore
    // an unresolved copy that was discarded for an earlier target.
    const evaluation = evaluatePlayerProjections({
      protocol: evaluatorProtocol(config, [target]),
      historyByAthlete: { [target.athleteId]: approvedHistory.map(wrapper => wrapper.row) },
      outcomes: [{ eventId: target.eventId, athleteId: target.athleteId,
        evidence: actual.status === 'played' ? outcomeRows : [] }]
    });
    check(digest(evaluation.models) === config.modelFingerprint, 'MODEL_FINGERPRINT_MISMATCH');
    const result = evaluation.targets[0];
    const played = actual.status === 'played';
    noteHistory(result.training, reasons);
    if (!result.training.records.some(game => game.played)) reasons.add('history_not_available_at_cutoff');
    const minutesActual = played ? minutesOutcome(wrapped, reasons) : null;
    const forecasts = minutesForecasts(result, approvedHistory);
    if (!Object.values(forecasts).some(Number.isFinite) &&
        !Object.values(result.forecasts).some(models => Object.values(models).some(model => Number.isFinite(model.value)))) {
      reasons.add('insufficient_history');
    }
    if (played && (!minutesActual || Object.values(result.actuals).some(outcome => outcome.status !== 'eligible'))) {
      reasons.add('required_model_input_missing');
    }
    return { ...row, reasons, eligibleTarget: true, played, result, minutesActual, minutesForecasts: forecasts };
  });
  return { rows, models: config.models };
}

function metricsOnly(scope, selected, methods, actual, forecast, config) {
  const passedFloor = selected.length >= config.thresholds.minPairs &&
    unique(selected.map(row => row.native.athleteId)) >= config.thresholds.minPlayers &&
    unique(selected.map(row => row.native.eventId)) >= config.thresholds.minEvents;
  const rows = selected.map(row => ({
    target: row.target, actual: { status: 'eligible', value: actual(row) },
    forecasts: Object.fromEntries(methods.map((method, i) => [i === 0 ? 'M3' : 'reference',
      { value: forecast(row, method), reasons: [] }]))
  }));
  const names = methods.map((_method, i) => i === 0 ? 'M3' : 'reference');
  const result = passedFloor ? summarizeMarket(rows, names, {
    minPairs: config.thresholds.minPairs, minPlayers: config.thresholds.minPlayers, minGroupPairs: config.thresholds.minPairs,
    minTeams: 2
  }) : null;
  const metrics = value => ({ mae: value?.mae ?? null, rmse: value?.rmse ?? null,
    meanSignedError: value?.meanSignedError ?? null });
  return {
    ...coverage(selected), cohortDenominator: scope.length,
    status: !selected.length ? 'unavailable' : passedFloor ? 'descriptive' : 'insufficient_reporting_support',
    models: Object.fromEntries(methods.map((method, i) => [method, metrics(result?.models[names[i]])])),
    ...(methods.length === 2 ? { pairedAbsoluteErrorDifference: result?.challengerComparisons.reference.maeDelta ?? null } : {})
  };
}

function benchmark(scope, methods, actual, forecast, config) {
  const eligible = scope.filter(row => Number.isFinite(actual(row)));
  const forecasts = method => scope.filter(row => Number.isFinite(forecast(row, method)));
  const selected = methods => eligible.filter(row => methods.every(method => Number.isFinite(forecast(row, method))));
  const pairs = methods.flatMap((first, index) => methods.slice(index + 1).map(second => [first, second]));
  return {
    eligibleOutcomes: coverage(eligible),
    forecastCounts: Object.fromEntries(methods.map(method => [method, coverage(forecasts(method))])),
    sufficientHistory: coverage(scope.filter(row => methods.some(method => Number.isFinite(forecast(row, method))))),
    singleModel: Object.fromEntries(methods.map(method => [method, metricsOnly(scope, selected([method]),
      [method], actual, forecast, config)])),
    pairs: Object.fromEntries(pairs.map(methods => [methods.join('_minus_'), metricsOnly(scope, selected(methods),
      methods, actual, forecast, config)]))
  };
}

function admissionSummary(rows) {
  const primary = Object.fromEntries(precedence.map(reason => [reason, 0]));
  const all = { ...primary };
  let admitted = 0;
  let pairable = 0;
  let defective = 0;
  for (const row of rows) {
    for (const reason of row.reasons) all[reason]++;
    const minutesReady = row.minutesActual && Object.values(row.minutesForecasts).some(Number.isFinite);
    const marketReady = row.result && markets.some(market => row.result.actuals[market].status === 'eligible' &&
      Object.values(row.result.forecasts[market]).some(model => Number.isFinite(model.value)));
    if (row.eligibleTarget && row.played && (minutesReady || marketReady)) {
      if ((minutesReady && Object.values(row.minutesForecasts).filter(Number.isFinite).length >= 2) ||
          (marketReady && markets.some(market => row.result.actuals[market].status === 'eligible' &&
            Object.values(row.result.forecasts[market]).filter(model => Number.isFinite(model.value)).length >= 2))) pairable++;
      admitted++;
      continue;
    }
    const reason = precedence.find(reason => row.reasons.has(reason)) ?? 'required_model_input_missing';
    primary[reason]++;
    if (defectReasons.has(reason)) defective++;
  }
  return { admitted, pairable, excluded: rows.length - admitted, defectivePrimary: defective,
    unavailableOrIneligiblePrimary: rows.length - admitted - defective,
    evidenceQualifiedTargets: coverage(rows.filter(row => row.eligibleTarget)),
    verifiedPlayedTargets: coverage(rows.filter(row => row.played)), primaryReasons: primary, allReasons: all };
}

function reportFor(frozen, evidence) {
  const { rows, models } = evaluateRows(frozen, evidence);
  const config = frozen.protocol;
  const periods = Object.fromEntries(['development', 'holdout', 'unassigned'].map(name => {
    const scope = rows.filter(row => row.period === name);
    return [name, {
      screened: coverage(scope), admission: admissionSummary(scope),
      minutes: {
        conditionalOnParticipation: true, legacyM2: 'no_standalone_minutes_output',
        outcomePrecision: Object.fromEntries(['exact_seconds', 'whole_minutes'].map(precision => [
          precision, scope.filter(row => row.minutesActual?.precision === precision).length
        ])),
        ...benchmark(scope, minuteModels, row => row.minutesActual?.value,
          (row, method) => row.minutesForecasts?.[method], config)
      },
      markets: Object.fromEntries(markets.map(market => [market, benchmark(scope, marketModels,
        row => row.result?.actuals[market].value, (row, method) => row.result?.forecasts[market][method].value, config)]))
    }];
  }));
  return {
    ...freezeSummary(frozen), admission: admissionSummary(rows), periods, aggregateOnly: true,
    modelFingerprint: digest(models), models, prospective: false,
    evaluationStatus: Object.values(periods).some(period =>
      Object.values(period.minutes.pairs).some(pair => pair.targets) ||
      Object.values(period.markets).some(market => Object.values(market.pairs).some(pair => pair.targets)))
      ? 'paired_samples_present' : 'no_eligible_pairs',
    interpretation: config.datasetKind === 'synthetic' ? 'software_validation_only' : 'historical_no_prospective_claim'
  };
}

function safe(callback) {
  try { return callback(); } catch (error) {
    if (error instanceof CohortError) throw error;
    throw new CohortError('INVALID_OR_UNREADABLE_EVIDENCE');
  }
}
export function freezeCohort(inventory) {
  return safe(() => freezeSummary(buildFrozen(inventory)));
}
export function evaluateCohort(inventory, evidence, approvedFingerprint) {
  return safe(() => {
    const frozen = buildFrozen(inventory);
    check(frozen.fingerprint === approvedFingerprint, 'COHORT_FINGERPRINT_MISMATCH');
    return reportFor(frozen, evidence);
  });
}

function runCli(args) {
  const [action, inventoryFile, evidenceFile, fingerprint, ...rest] = args;
  check(!rest.length && inventoryFile &&
    (action === 'freeze' && !evidenceFile || action === 'report' && evidenceFile && /^[a-f0-9]{64}$/.test(fingerprint ?? '')),
  'INVALID_COMMAND');
  const read = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const frozen = buildFrozen(read(inventoryFile));
  if (action === 'freeze') return freezeSummary(frozen);
  check(frozen.fingerprint === fingerprint, 'COHORT_FINGERPRINT_MISMATCH');
  return reportFor(frozen, read(evidenceFile));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(safe(() => runCli(process.argv.slice(2))), null, 2));
  } catch (error) {
    // No original errors, input paths, provider bodies, or keys cross the CLI boundary.
    console.error(JSON.stringify({ error: error instanceof CohortError ? error.message : 'UNEXPECTED_ERROR' }));
    process.exitCode = 1;
  }
}