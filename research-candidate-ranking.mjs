import { coverageStatus, keyOf, trainingFor } from './chronological-evaluation.mjs';
import { projectPlayerMarkets } from './player-projection.mjs';
import { estimateMarketProbabilities } from './market-probabilities.mjs';
import { checkLine } from './probability-evaluation.mjs';

const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const MODES = ['strict_point_in_time', 'retrospective_chronological'];
const LINE_KINDS = ['synthetic_research', 'observed_bookmaker'];
const MODELS = ['P0', 'P1', 'P2'];
const CLASSIFICATIONS = [
  'research_ready', 'partial_research', 'insufficient_evidence', 'missing_line', 'invalid_or_conflicting_input'
];
const ARCHIVE_ORDER = ['complete_verified', 'known_incomplete', 'unknown'];
const EVIDENCE_ORDER = ['linked_with_caller_source_ref', 'linked_without_source_ref', 'declared_only', 'conflicting'];
const LINE_EVIDENCE_ORDER = ['caller_attested_observation', 'declared_synthetic', 'missing_or_unverified', 'not_supplied'];
const ORDERING = [
  'classification', 'target_evidence', 'line_provenance', 'archive_completeness',
  'market_coverage_descending', 'valid_market_sample_descending', 'eligible_model_outputs_descending',
  'observation_id_ascending'
];

const MESSAGES = {
  research_ready: 'Sufficient structured evidence and model coverage for experimental research.',
  partial_research: 'Some experimental outputs are available, with remaining evidence or model gaps.',
  insufficient_evidence: 'The available history did not produce an eligible experimental output.',
  missing_line: 'No market line was supplied.',
  invalid_or_conflicting_input: 'This observation was excluded from research calculation.',
  invalid_target: 'Target identity, market, or chronology is malformed.',
  invalid_market_line: 'The supplied line or its declared provenance is malformed.',
  contradictory_target_evidence: 'Supplied target evidence disagrees with the declared target.',
  conflicting_target_identity: 'Target declarations disagree on event or athlete identity.',
  duplicate_observation: 'Multiple candidates declare the same market-line observation.',
  invalid_archive_attestation: 'The archive completeness attestation is malformed.',
  line_at_or_after_cutoff: 'The supplied line was observed at or after the cutoff.',
  line_uses_ineligible_history: 'The line depends on target or otherwise ineligible history.',
  line_event_mismatch: 'The source line refers to a different target event.',
  original_line_mismatch: 'The original line and normalized line disagree.',
  strict_line_availability_unverified: 'The observed line has insufficient evidence of pre-cutoff availability.',
  target_source_reference_missing: 'Target linkage lacks a matching supplied source reference.',
  archive_completeness_unknown: 'Historical completeness is unknown.',
  archive_incomplete: 'The archive attestation identifies incomplete historical coverage.',
  retrospective_evidence_only: 'Retrospective completion does not establish historical statistics availability.',
  historical_identity_mismatch: 'Historical rows with mismatched identity were excluded.',
  historical_event_conflict: 'Conflicting historical event copies were excluded.',
  insufficient_recent_appearances: 'Fewer than 20 admitted appearances are available for the latest window.',
  incomplete_market_coverage: 'Some admitted appearances lack valid values for this market.',
  probability_models_disagree: 'Eligible experimental models assign different probabilities.',
  uncalibrated_models: 'Genuine held-out probability calibration has yet to be established.'
};

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const suppliedString = value => typeof value === 'string' && value.trim().length > 0;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const numericLine = value => typeof value === 'number' && value >= 0 && Number.isSafeInteger(2 * value);

function readLine(input) {
  if (input == null) return { value: null, kind: 'missing_line', valid: true };
  const kind = LINE_KINDS.includes(input.kind) ? input.kind : 'invalid_line';
  const optional = ['sourceId', 'availabilityRef', 'bookmaker'].every(key => input[key] == null || suppliedString(input[key]));
  const original = input.originalLine ?? null;
  const valid = isRecord(input) && kind !== 'invalid_line' && optional && numericLine(input.value) &&
    (input.observedAt == null || isTime(input.observedAt)) &&
    (input.sourceEventId == null || isId(input.sourceEventId)) &&
    (original === null || typeof original === 'string' || (typeof original === 'number' && Number.isFinite(original))) &&
    (input.derivedFromEventIds == null || (Array.isArray(input.derivedFromEventIds) && input.derivedFromEventIds.every(isId)));
  if (!valid) return { value: null, kind, valid: false };
  return {
    kind, valid,
    value: {
      value: input.value, kind, originalLine: original, observedAt: input.observedAt ?? null,
      sourceId: input.sourceId ?? null, availabilityRef: input.availabilityRef ?? null,
      sourceEventId: input.sourceEventId ?? null, bookmaker: input.bookmaker ?? null,
      derivedFromEventIds: input.derivedFromEventIds == null ? null : [...input.derivedFromEventIds],
      derivation: input.derivation === 'target_outcome' ? 'target_outcome' : null
    }
  };
}

function readTarget(input, reportCutoff) {
  if (!isRecord(input)) return null;
  const { eventId, athleteId, teamId, season, phase, startAt, cutoff } = input;
  const opponentId = input.opponentId ?? null;
  if (![eventId, athleteId, teamId].every(isId) || (opponentId !== null && (!isId(opponentId) || opponentId === teamId)) ||
      !Number.isInteger(season) || season < 1947 || season > 9999 ||
      !['regular', 'postseason', 'preseason', 'play-in'].includes(phase) ||
      !isTime(startAt) || !isTime(cutoff) || cutoff >= startAt || cutoff > reportCutoff) return null;
  return { eventId, athleteId, teamId, opponentId, season, phase, startAt, cutoff };
}

function readTargetEvidence(target, source) {
  if (!target || source == null) return { status: 'declared_only', sourceRef: null, verifiedOpponentId: null };
  const fields = ['eventId', 'athleteId', 'teamId', 'season', 'phase', 'startAt'];
  const opponentId = source.opponentId ?? null;
  if (!isRecord(source) || fields.some(key => target[key] !== source[key]) ||
      (opponentId !== null && (!isId(opponentId) || opponentId === target.teamId ||
        (target.opponentId !== null && target.opponentId !== opponentId)))) {
    return { status: 'conflicting', sourceRef: null, verifiedOpponentId: null };
  }
  const sourceRef = suppliedString(source.sourceRef) ? source.sourceRef : null;
  return {
    status: sourceRef ? 'linked_with_caller_source_ref' : 'linked_without_source_ref',
    sourceRef, verifiedOpponentId: opponentId
  };
}

function inspectCandidates(candidates, reportCutoff) {
  const ids = new Set();
  const events = new Map();
  const duplicates = new Map();
  const rows = candidates.map(candidate => {
    const id = candidate?.observationId;
    if (!isId(id) || ids.has(id)) throw new TypeError('Expected unique, valid observation IDs.');
    ids.add(id);
    const target = readTarget(candidate.target, reportCutoff);
    const market = MARKETS.includes(candidate.market) ? candidate.market : null;
    const mode = MODES.includes(candidate.evidenceMode) ? candidate.evidenceMode : 'unspecified';
    const line = readLine(candidate.line);
    const targetEvidence = readTargetEvidence(target, candidate.targetEvidence);
    if (target && targetEvidence.verifiedOpponentId !== null) target.opponentId = targetEvidence.verifiedOpponentId;
    const row = { id, target, market, mode, line, targetEvidence, archive: candidate.archiveCoverage, issues: [] };
    if (!target || !market || mode === 'unspecified') row.issues.push('invalid_target');
    if (!line.valid) row.issues.push('invalid_market_line');
    if (targetEvidence.status === 'conflicting') row.issues.push('contradictory_target_evidence');
    if (target) {
      if (!events.has(target.eventId)) events.set(target.eventId, []);
      events.get(target.eventId).push(row);
    }
    if (target && market && line.valid) {
      const value = line.value;
      const key = JSON.stringify([keyOf(target), market, mode, line.kind, value?.value, value?.sourceId, value?.observedAt]);
      if (!duplicates.has(key)) duplicates.set(key, []);
      duplicates.get(key).push(row);
    }
    return row;
  });
  const consistent = new Map();
  const conflicted = new Set();
  for (const [eventId, present] of events) {
    const first = present[0].target;
    const teams = new Set();
    const athleteTeams = new Map();
    const identityConflict = present.some(({ target }) => {
      teams.add(target.teamId);
      if (target.opponentId !== null) teams.add(target.opponentId);
      const previous = athleteTeams.get(target.athleteId);
      athleteTeams.set(target.athleteId, target.teamId);
      return target.startAt !== first.startAt || target.phase !== first.phase || target.season !== first.season ||
        (previous !== undefined && previous !== target.teamId);
    });
    if (identityConflict || teams.size > 2) {
      conflicted.add(eventId);
      for (const row of present) row.issues.push('conflicting_target_identity');
    } else consistent.set(eventId, {
      startAt: first.startAt, season: first.season, phase: first.phase, teams, athleteTeams
    });
  }
  for (const copies of duplicates.values()) {
    if (copies.length > 1) for (const row of copies) row.issues.push('duplicate_observation');
  }
  return { rows, events: consistent, conflicted };
}

function explain(codes) {
  return [...new Set(codes)].map(code => ({
    code,
    message: MESSAGES[code] ?? code.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()) + '.'
  }));
}

function skipped(row, reasons, classification = 'invalid_or_conflicting_input') {
  return {
    classification, reasons, archiveCoverage: { status: 'unknown', acceptedRecentCount: null },
    lineStatus: row.line.valid ? 'not_evaluated' : 'invalid_market_line', lineProvenance: 'not_supplied',
    history: null, pointProjection: null, probabilities: null, disagreement: null,
    training: null, eligibleModelOutputCount: 0
  };
}

function process(row, getTraining) {
  if (row.issues.length) return skipped(row, row.issues);
  const training = getTraining(row);
  let archiveCoverage;
  try {
    archiveCoverage = coverageStatus(row.archive, training.appearances.slice(-20));
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return skipped(row, ['invalid_archive_attestation']);
  }
  const { line, market, target, mode } = row;
  const { status, provenanceStatus } = checkLine(line.value, target, new Set(training.appearances.map(item => item.id)),
    mode === 'strict_point_in_time');
  const usable = status === 'eligible';
  const profile = usable ? training.profileForLines({ [market]: line.value.value }) : training.profile;
  const projected = projectPlayerMarkets(profile);
  const pointProjection = projected.markets[market];
  const probability = usable ? estimateMarketProbabilities({
    profile, projection: projected, lines: { [market]: line.value },
    target: { eventId: target.eventId, startAt: target.startAt }
  }) : null;
  const result = probability?.markets[market];
  const probabilities = result?.models ?? Object.fromEntries(MODELS.map(id => [
    id, { eligible: false, probabilities: null, reasons: [status] }
  ]));
  const stats = profile.windows.last20.markets[market];
  const appearanceCount = profile.windows.last20.appearanceCount;
  const history = {
    ...result?.history, window: 'last20', requestedAppearances: 20, appearanceCount,
    validSampleSize: stats.validSampleSize, coverage: appearanceCount ? stats.validSampleSize / appearanceCount : null,
    completeness: stats.completeness, mean: stats.mean, sampleVariance: stats.sampleVariance,
    sampleStandardDeviation: stats.sampleStandardDeviation
  };
  const eligibleProbabilityCount = MODELS.filter(id => probabilities[id].eligible).length;
  const eligibleModelOutputCount = eligibleProbabilityCount + Number(pointProjection.eligible);
  const linked = row.targetEvidence.status === 'linked_with_caller_source_ref';
  let classification;
  if (status === 'line_missing') classification = 'missing_line';
  else if (!usable && status !== 'strict_line_availability_unverified') classification = 'invalid_or_conflicting_input';
  else if (linked && pointProjection.eligible && eligibleProbabilityCount === MODELS.length) classification = 'research_ready';
  else classification = eligibleModelOutputCount > 0 ? 'partial_research' : 'insufficient_evidence';
  const reasons = [];
  if (!usable && status !== 'line_missing') reasons.push(status);
  if (!linked) reasons.push('target_source_reference_missing');
  if (archiveCoverage.status === 'unknown') reasons.push('archive_completeness_unknown');
  if (archiveCoverage.status === 'known_incomplete') reasons.push('archive_incomplete');
  if (appearanceCount < 20) reasons.push('insufficient_recent_appearances');
  if (stats.validSampleSize < appearanceCount) reasons.push('incomplete_market_coverage');
  const quality = training.audit.adapterQuality;
  if (quality.rejectedRowsByReason.identity_mismatch) reasons.push('historical_identity_mismatch');
  const conflicts = mode === 'strict_point_in_time' ? quality.strictConflictingEventIds : quality.retrospectiveConflictingEventIds;
  if (conflicts.length || training.audit.conflictingDeclaredEventsExcluded) reasons.push('historical_event_conflict');
  if (Object.values(result?.disagreement ?? {}).some(value => value > probability.probabilitySumTolerance)) {
    reasons.push('probability_models_disagree');
  }
  if (usable) for (const id of MODELS) reasons.push(...probabilities[id].reasons);
  reasons.push(...pointProjection.reasons);

  return {
    classification, reasons, archiveCoverage, lineStatus: status, lineProvenance: provenanceStatus,
    history, pointProjection: { modelVersion: projected.modelVersion, ...pointProjection }, probabilities, disagreement: result?.disagreement ?? null, eligibleModelOutputCount,
    training: {
      admittedEventIds: profile.appearances.map(item => item.id),
      recentEventIds: projected.featureCoverage.recentEventIds,
      precedingEventIds: projected.featureCoverage.precedingEventIds,
      provenance: training.audit.provenance,
      adapterQuality: quality,
      chronologyExclusions: {
        scopeOrTarget: training.audit.excludedScopeOrTarget,
        conflictingDeclaredEvents: training.audit.conflictingDeclaredEventsExcluded,
        declaredPhaseConflictEventIds: training.audit.declaredPhaseConflictEventIds,
        declaredAthleteTeamConflictEventIds: training.audit.declaredAthleteTeamConflictEventIds,
        missingRetrospectiveCompletion: training.audit.missingRetrospectiveCompletion,
        knownLateRetrospectiveValues: training.audit.retrospectiveValuesKnownLate
      }
    }
  };
}

function order(a, b) {
  const left = [CLASSIFICATIONS.indexOf(a.classification), EVIDENCE_ORDER.indexOf(a.evidence.targetLinkage),
    LINE_EVIDENCE_ORDER.indexOf(a.evidence.lineProvenance), ARCHIVE_ORDER.indexOf(a.archiveCoverage.status),
    -(a.history?.coverage ?? -1), -(a.history?.validSampleSize ?? 0), -a.eligibleModelOutputCount];
  const right = [CLASSIFICATIONS.indexOf(b.classification), EVIDENCE_ORDER.indexOf(b.evidence.targetLinkage),
    LINE_EVIDENCE_ORDER.indexOf(b.evidence.lineProvenance), ARCHIVE_ORDER.indexOf(b.archiveCoverage.status),
    -(b.history?.coverage ?? -1), -(b.history?.validSampleSize ?? 0), -b.eligibleModelOutputCount];
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] - right[i];
  return compare(a.observationId, b.observationId);
}

export function rankResearchCandidates({ schemaVersion, reportCutoff, datasetKind, candidates, historyByAthlete = {} }) {
  if (schemaVersion !== 1 || !isTime(reportCutoff) || !['synthetic', 'historical'].includes(datasetKind) ||
      !Array.isArray(candidates) || !isRecord(historyByAthlete) ||
      Object.entries(historyByAthlete).some(([id, history]) => !isId(id) || !Array.isArray(history))) {
    throw new TypeError('Expected a version 1 ranking request, report cutoff and valid cohort input.');
  }
  const { rows, events, conflicted } = inspectCandidates(candidates, reportCutoff);
  const cache = new Map();
  const getTraining = row => {
    const { target, mode } = row;
    const key = JSON.stringify([keyOf(target), target.cutoff, mode]);
    if (cache.has(key)) return cache.get(key);
    const sources = Object.hasOwn(historyByAthlete, target.athleteId) ? historyByAthlete[target.athleteId] : [];
    const phaseConflicts = new Set();
    const athleteTeamConflicts = new Set();
    const scope = sources.filter(item => {
      const event = item?.event;
      const result = item?.result;
      if (conflicted.has(event?.id) || conflicted.has(result?.eventId)) return false;
      const declared = events.get(event?.id);
      if (!declared) return true;
      const declaredTeam = declared.athleteTeams.get(result?.athleteId);
      const phaseConflict = event.phase !== declared.phase;
      const athleteTeamConflict = result?.eventId === event.id && declaredTeam !== undefined &&
        result.teamId !== declaredTeam;
      if (phaseConflict) phaseConflicts.add(event.id);
      if (athleteTeamConflict) athleteTeamConflicts.add(event.id);
      return !phaseConflict && !athleteTeamConflict;
    });
    const training = trainingFor(target, { evidenceMode: mode, seasons: [target.season], phase: target.phase }, scope, events);
    training.audit.conflictingDeclaredEventsExcluded = sources.length - scope.length;
    training.audit.declaredPhaseConflictEventIds = [...phaseConflicts].sort(compare);
    training.audit.declaredAthleteTeamConflictEventIds = [...athleteTeamConflicts].sort(compare);
    cache.set(key, training);
    return training;
  };
  const groups = new Map();
  const counts = Object.fromEntries(CLASSIFICATIONS.map(key => [key, 0]));
  const sourceCounts = Object.fromEntries([...LINE_KINDS, 'missing_line', 'invalid_line'].map(key => [key, 0]));
  for (const row of rows) {
    const result = process(row, getTraining);
    const { reasons, lineProvenance, ...fields } = result;
    const retrospective = row.mode === 'retrospective_chronological';
    const observation = {
      observationId: row.id, target: row.target, market: row.market, datasetKind, line: row.line.value,
      ...fields,
      evidence: {
        mode: row.mode, pointInTimeIndependentlyVerified: retrospective ? false : null,
        sourceAuthenticity: 'upstream_caller_responsibility',
        targetLinkage: row.issues.includes('conflicting_target_identity') ? 'conflicting' : row.targetEvidence.status,
        targetSourceRef: row.targetEvidence.sourceRef, verifiedOpponentId: row.targetEvidence.verifiedOpponentId,
        lineProvenance, currentBookmakerAvailability: null
      },
      explanations: explain([fields.classification, ...(retrospective ? ['retrospective_evidence_only'] : []),
        ...reasons, 'uncalibrated_models'])
    };
    const key = row.mode + ':' + row.line.kind;
    if (!groups.has(key)) groups.set(key, { evidenceMode: row.mode, lineKind: row.line.kind, observations: [] });
    groups.get(key).observations.push(observation);
    counts[observation.classification]++;
    sourceCounts[row.line.kind]++;
  }
  return {
    schemaVersion: 1, reportCutoff, datasetKind, interpretation: 'experimental_unvalidated_research',
    rankingPolicy: {
      version: 'research-lexicographic-v1', fields: [...ORDERING], classificationOrder: [...CLASSIFICATIONS],
      targetEvidenceOrder: [...EVIDENCE_ORDER], lineProvenanceOrder: [...LINE_EVIDENCE_ORDER],
      archiveOrder: [...ARCHIVE_ORDER]
    },
    groups: [...groups.keys()].sort(compare).map(key => {
      const { observations, ...group } = groups.get(key);
      return { ...group, observations: observations.sort(order) };
    }),
    summary: {
      totalObservations: rows.length, researchReady: counts.research_ready, partialResearch: counts.partial_research,
      invalidOrAbstained: counts.invalid_or_conflicting_input + counts.insufficient_evidence + counts.missing_line,
      classificationCounts: counts, syntheticObservations: sourceCounts.synthetic_research,
      observedBookmakerObservations: sourceCounts.observed_bookmaker, lineKindCounts: sourceCounts,
      validatedBettingRecommendations: 0
    },
    bettingRecommendations: { status: 'no_validated_betting_recommendations', count: 0 }
  };
}
