export const MAX_REPORT_BYTES = 2 * 1024 * 1024;
export const MAX_OBSERVATIONS = 300;
export const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
export const CLASSIFICATIONS = {
  research_ready: 'Research ready', partial_research: 'Partial research',
  insufficient_evidence: 'Insufficient evidence', missing_line: 'Missing line',
  invalid_or_conflicting_input: 'Invalid or conflicting input'
};
export const MODES = {
  strict_point_in_time: 'Strict point-in-time admission',
  retrospective_chronological: 'Retrospective research',
  unspecified: 'Unspecified evidence'
};
export const LINE_KINDS = {
  synthetic_research: 'Synthetic research lines', observed_bookmaker: 'Observed bookmaker lines',
  missing_line: 'Missing lines', invalid_line: 'Malformed lines'
};
export const MODELS = { P0: 'P0 · Empirical', P1: 'P1 · Rounded normal', P2: 'P2 · Poisson' };
export const OUTCOMES = ['over', 'under', 'push'];

const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const time = value => count(value) && value <= 8640000000000000;
const label = (value, limit = 512) => typeof value === 'string' && value.trim().length > 0 && value.length <= limit;
const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;
const nonnegative = value => Number.isFinite(value) && value >= 0;
const nullable = (value, test) => value === null || test(value);
const list = (value, limit = 1000) => Array.isArray(value) && value.length <= limit && value.every(item => label(item));
const optionalList = value => value == null || list(value);

function validTarget(target, cutoff) {
  return isObject(target) && [target.athleteId, target.eventId, target.teamId].every(value => label(value)) &&
    nullable(target.opponentId ?? null, label) && target.opponentId !== target.teamId &&
    count(target.season) && target.season >= 1947 && target.season <= 9999 &&
    ['regular', 'postseason', 'preseason', 'play-in'].includes(target.phase) &&
    time(target.startAt) && time(target.cutoff) && target.cutoff <= cutoff && target.cutoff < target.startAt;
}

function validProbability(model, line) {
  if (!isObject(model) || typeof model.eligible !== 'boolean' || !list(model.reasons, 40)) return false;
  const p = model.probabilities;
  if (!model.eligible) return p === null;
  return line !== null && isObject(p) && OUTCOMES.every(key => fraction(p[key])) &&
    Math.abs(p.over + p.under + p.push - 1) <= 1e-12 &&
    (Number.isInteger(line.value) || p.push === 0) && (line.value !== 0 || p.under === 0);
}

const CONSISTENCY_TOLERANCE = 1e-12;
const equalIds = (left, right) => left.length === right.length && left.every((id, i) => id === right[i]);

function validTraining(row) {
  const { training, history, target } = row;
  const { admittedEventIds, recentEventIds, precedingEventIds, provenance } = training;
  if (!list(admittedEventIds) || !list(recentEventIds, 5) || !list(precedingEventIds, 15) ||
      !equalIds(recentEventIds, admittedEventIds.slice(-5)) ||
      !equalIds(precedingEventIds, admittedEventIds.slice(-20, -5)) ||
      (history && history.appearanceCount !== Math.min(20, admittedEventIds.length)) ||
      (row.archiveCoverage.acceptedRecentCount !== null &&
        row.archiveCoverage.acceptedRecentCount !== Math.min(20, admittedEventIds.length)) ||
      !Array.isArray(provenance) || provenance.length > 1000 || !target) return false;

  const ids = new Set();
  const strict = row.evidence.mode === 'strict_point_in_time';
  for (const entry of provenance) {
    if (!isObject(entry) || !label(entry.id) || ids.has(entry.id) || entry.id === target.eventId ||
        !nullable(entry.finalAt, time) || !nullable(entry.observedAt, time) || !nullable(entry.availableAt, time) ||
        (strict ? entry.observedAt === null || entry.observedAt >= target.cutoff || entry.classification !== undefined
          : row.evidence.mode !== 'retrospective_chronological' || entry.classification !== 'retrospective_only' ||
            entry.finalAt === null || entry.finalAt >= target.cutoff) ||
        (entry.finalAt !== null && entry.observedAt !== null && entry.finalAt > entry.observedAt) ||
        (entry.availableAt !== null && (entry.availableAt >= target.cutoff ||
          (entry.finalAt !== null && entry.availableAt < entry.finalAt) ||
          (entry.observedAt !== null && entry.availableAt > entry.observedAt)))) return false;
    ids.add(entry.id);
  }
  // An explicit DNP can appear in the provenance without entering a played sample.
  return admittedEventIds.every(id => ids.has(id));
}

function checkModelSupport(row, eligibleModels) {
  const { pointProjection: point, history, training, probabilities } = row;
  if ((point?.eligible || eligibleModels.length) && (!history || !training)) {
    throw new Error('Eligible outputs require historical sample and training evidence.');
  }
  if (point) {
    const baseline = point.longerTermBaseline;
    const recent = point.recentProductionPerMinute;
    const preceding = point.precedingProductionPerMinute;
    const recentSize = training?.recentEventIds.length ?? 0;
    const precedingSize = training?.precedingEventIds.length ?? 0;
    const validRate = (rate, size) => isObject(rate) && count(rate.sampleSize) && rate.sampleSize <= size &&
      (rate.sampleSize ? nonnegative(rate.value) : rate.value === null);
    if (!history || !training || point.modelVersion !== 'minutes-rate-v1' ||
        baseline?.sampleSize !== history.validSampleSize ||
        !validRate(recent, recentSize) || !validRate(preceding, precedingSize) ||
        recent.sampleSize + preceding.sampleSize > history.validSampleSize ||
        (point.eligible && (!nonnegative(point.expectedProductionPerMinute) ||
          recent.sampleSize < Math.max(3, Math.ceil(recentSize * 0.6)) ||
          preceding.sampleSize < Math.max(8, Math.ceil(precedingSize * 0.6))))) {
      throw new Error('Point projection contradicts the supplied historical sample or rate windows.');
    }
  }

  if (probabilities?.P0.eligible) {
    const counts = history.counts;
    if (history.validSampleSize < 12 || history.coverage < 0.75 || !isObject(counts) ||
        !OUTCOMES.every(key => count(counts[key])) || counts.over + counts.under + counts.push !== history.validSampleSize ||
        (!Number.isInteger(row.line.value) && counts.push !== 0) || (row.line.value === 0 && counts.under !== 0)) {
      throw new Error('P0 eligibility contradicts the supplied historical sample or counts.');
    }
  }
  if (probabilities?.P1.eligible && (!point?.eligible || history.validSampleSize < 2 ||
      history.sampleStandardDeviation === null || probabilities.P1.normalLocation !== point.projection ||
      probabilities.P1.effectiveSigma !== Math.max(0.5, history.sampleStandardDeviation))) {
    throw new Error('P1 eligibility contradicts the supplied point projection or dispersion.');
  }
  if (probabilities?.P2.eligible && (!point?.eligible || probabilities.P2.rate !== point.projection ||
      probabilities.P2.rate > 10000)) {
    throw new Error('P2 eligibility contradicts the supplied point projection or rate.');
  }
}

function validDisagreement(disagreement, eligibleModels) {
  if (disagreement === null) return eligibleModels.length < 2;
  if (!isObject(disagreement)) return false;
  return OUTCOMES.every(key => {
    if (eligibleModels.length < 2) return disagreement[key] === null;
    const values = eligibleModels.map(model => model.probabilities[key]);
    const expected = Math.max(...values) - Math.min(...values);
    return fraction(disagreement[key]) && Math.abs(disagreement[key] - expected) <= CONSISTENCY_TOLERANCE;
  });
}

function checkObservation(row, group, report, ids, events, observations) {
  if (!isObject(row) || !label(row.observationId) || ids.has(row.observationId) ||
      !Object.hasOwn(CLASSIFICATIONS, row.classification) || row.datasetKind !== report.datasetKind ||
      !isObject(row.evidence) || row.evidence.mode !== group.evidenceMode ||
      !label(row.evidence.targetLinkage) || !label(row.evidence.lineProvenance) ||
      !nullable(row.evidence.targetSourceRef, label) ||
      !nullable(row.playerLabel ?? null, label) || !label(row.lineStatus) ||
      !isObject(row.archiveCoverage) || !['complete_verified', 'known_incomplete', 'unknown'].includes(row.archiveCoverage.status) ||
      !nullable(row.archiveCoverage.acceptedRecentCount, count) ||
      !optionalList(row.archiveCoverage.missingEventIds) || !optionalList(row.archiveCoverage.unexpectedEventIds) ||
      !Array.isArray(row.explanations) || row.explanations.length > 80 ||
      !row.explanations.every(item => isObject(item) && label(item.code) && label(item.message, 1500))) {
    throw new Error('Invalid or duplicate observation in the research report.');
  }
  ids.add(row.observationId);
  const invalid = row.classification === 'invalid_or_conflicting_input';
  const { targetLinkage, targetSourceRef } = row.evidence;
  if (!['linked_with_caller_source_ref', 'linked_without_source_ref', 'declared_only', 'conflicting'].includes(targetLinkage) ||
      (targetLinkage !== 'conflicting' && (targetSourceRef !== null) !== (targetLinkage === 'linked_with_caller_source_ref')) ||
      (targetLinkage === 'conflicting' && !invalid)) throw new Error('Target linkage contradicts its caller source reference.');
  if (!(invalid && row.target === null) && !validTarget(row.target, report.reportCutoff)) {
    throw new Error('Invalid target identity or cutoff.');
  }
  if (!(invalid && row.market === null) && !MARKETS.includes(row.market)) throw new Error('Unsupported market.');
  const line = row.line;
  if (line === null ? (!invalid && group.lineKind !== 'missing_line') :
    (!isObject(line) || line.kind !== group.lineKind ||
      !['synthetic_research', 'observed_bookmaker'].includes(line.kind) ||
      typeof line.value !== 'number' || line.value < 0 || !Number.isSafeInteger(line.value * 2) ||
      !nullable(line.observedAt, time) || !nullable(line.sourceId, label) ||
      !nullable(line.availabilityRef, label) || !nullable(line.bookmaker, label) ||
      (!invalid && line.observedAt !== null && line.observedAt >= row.target.cutoff))) {
    throw new Error('The market line contradicts its group or observation cutoff.');
  }
  if (line?.kind === 'observed_bookmaker' && row.lineStatus === 'eligible' && group.evidenceMode === 'strict_point_in_time') {
    const original = line.originalLine;
    const numericOriginal = typeof original === 'number' ||
      (typeof original === 'string' && /^\d+(?:\.\d+)?$/.test(original.trim()));
    if (row.evidence.lineProvenance !== 'caller_attested_observation' ||
        !label(line.sourceId) || !label(line.availabilityRef) || !time(line.observedAt) ||
        !row.target || line.observedAt >= row.target.cutoff ||
        (line.sourceEventId != null && line.sourceEventId !== row.target.eventId) ||
        (numericOriginal && Number(original) !== line.value) || line.derivation === 'target_outcome' ||
        (line.derivedFromEventIds != null && (!list(line.derivedFromEventIds) ||
          !line.derivedFromEventIds.every(id => row.training?.admittedEventIds?.includes?.(id))))) {
      throw new Error('Strict observed line contradicts its pre-cutoff availability evidence.');
    }
  }
  if (row.history !== null) {
    const h = row.history;
    if (!isObject(h) || !count(h.validSampleSize) || !count(h.appearanceCount) ||
        h.appearanceCount > 20 || h.validSampleSize > h.appearanceCount ||
        h.coverage !== (h.appearanceCount ? h.validSampleSize / h.appearanceCount : null) ||
        !nullable(h.sampleStandardDeviation, nonnegative)) throw new Error('Invalid historical coverage.');
  }
  const point = row.pointProjection;
  if (point !== null && (!isObject(point) || typeof point.eligible !== 'boolean' || !list(point.reasons, 40) ||
      (point.eligible ? !nonnegative(point.projection) : point.projection !== null))) {
    throw new Error('Invalid point projection.');
  }
  if (row.probabilities !== null && (!isObject(row.probabilities) ||
      !Object.keys(MODELS).every(key => validProbability(row.probabilities[key], line)))) {
    throw new Error('Invalid model probabilities or abstention.');
  }
  const eligibleModels = Object.keys(MODELS).map(key => row.probabilities?.[key]).filter(model => model?.eligible);
  const eligible = eligibleModels.length;
  if (row.eligibleModelOutputCount !== eligible + Number(point?.eligible === true) ||
      (row.classification === 'research_ready' && (!line || row.lineStatus !== 'eligible' || eligible !== 3 ||
        !point?.eligible || !row.history || row.evidence.targetLinkage !== 'linked_with_caller_source_ref')) ||
      (row.classification === 'missing_line' && (line !== null || eligible !== 0)) ||
      (row.classification === 'insufficient_evidence' && row.eligibleModelOutputCount !== 0) ||
      (row.classification === 'partial_research' && row.eligibleModelOutputCount === 0) ||
      (invalid && eligible !== 0) ||
      (row.lineStatus !== 'eligible' && eligible !== 0)) {
    throw new Error('Research classification contradicts the supplied outputs.');
  }
  if (!validDisagreement(row.disagreement, eligibleModels)) {
    throw new Error('Model disagreement contradicts the eligible probabilities.');
  }
  if (row.training !== null) {
    const training = row.training;
    const diagnostics = training?.chronologyExclusions;
    const quality = training?.adapterQuality;
    if (!isObject(training) || !list(training.admittedEventIds) ||
        new Set(training.admittedEventIds).size !== training.admittedEventIds.length ||
        training.admittedEventIds.includes(row.target?.eventId) ||
        !optionalList(diagnostics?.declaredPhaseConflictEventIds) ||
        !optionalList(diagnostics?.declaredAthleteTeamConflictEventIds) ||
        !optionalList(quality?.strictConflictingEventIds) || !optionalList(quality?.retrospectiveConflictingEventIds) || !validTraining(row)) {
      throw new Error('Invalid training evidence diagnostics.');
    }
  }
  checkModelSupport(row, eligibleModels);
  if (invalid) return; // Upstream can report contradictory declarations as quarantined rows.
  const target = row.target;
  const identity = JSON.stringify([target.startAt, target.season, target.phase]);
  const event = events.get(target.eventId) ?? { identity, athletes: new Map(), teams: new Set() };
  const existingTeam = event.athletes.get(target.athleteId);
  event.teams.add(target.teamId);
  if (target.opponentId != null) event.teams.add(target.opponentId);
  if (event.identity !== identity || event.teams.size > 2 || (existingTeam !== undefined && existingTeam !== target.teamId)) {
    throw new Error('Contradictory event or athlete team declarations.');
  }
  event.athletes.set(target.athleteId, target.teamId);
  events.set(target.eventId, event);
  const observation = JSON.stringify([target.eventId, target.athleteId, row.market, group.evidenceMode,
    group.lineKind, line?.value, line?.sourceId, line?.observedAt]);
  if (observations.has(observation)) throw new Error('Duplicate market-line observation.');
  observations.add(observation);
}

export function validateResearchReport(report) {
  if (!isObject(report) || report.schemaVersion !== 1 || report.rankingPolicy?.version !== 'research-lexicographic-v1') {
    throw new Error('Unsupported research report schema. Use a Step 76.1A version 1 ranking report.');
  }
  if (!['synthetic', 'historical'].includes(report.datasetKind) || !time(report.reportCutoff) ||
      !Array.isArray(report.groups) || report.groups.length > 12) throw new Error('Invalid report context or groups.');
  const ids = new Set();
  const groups = new Set();
  const events = new Map();
  const observations = new Set();
  let total = 0;
  for (const group of report.groups) {
    if (!isObject(group) || !Object.hasOwn(MODES, group.evidenceMode) ||
        !Object.hasOwn(LINE_KINDS, group.lineKind) || !Array.isArray(group.observations)) {
      throw new Error('Invalid evidence or line group.');
    }
    const key = group.evidenceMode + ':' + group.lineKind;
    if (groups.has(key)) throw new Error('Duplicate evidence and line group.');
    groups.add(key);
    total += group.observations.length;
    if (total > MAX_OBSERVATIONS) throw new Error('Research reports are limited to 300 observations.');
    for (const row of group.observations) checkObservation(row, group, report, ids, events, observations);
  }
  return report;
}

export async function readResearchReport(file) {
  if (file.size > MAX_REPORT_BYTES) throw new Error('Research report exceeds the 2 MiB file limit.');
  const source = await file.text();
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error('The file is not valid JSON.');
  }
  return validateResearchReport(parsed);
}

export function filterResearchGroups(groups, filters) {
  return groups.filter(group => !filters.mode || group.evidenceMode === filters.mode).map(group => ({
    ...group, observations: group.observations.filter(row =>
      (!filters.market || row.market === filters.market) &&
      (!filters.classification || row.classification === filters.classification))
  })).filter(group => group.observations.length);
}

const lisbon = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Lisbon', day: '2-digit', month: 'short', year: 'numeric',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
export const formatLisbon = value => time(value) ? lisbon.format(value) + ' Lisbon' : 'Unavailable';
