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
  const eligible = Object.keys(MODELS).filter(key => row.probabilities?.[key]?.eligible).length;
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
  if (row.disagreement !== null && (!isObject(row.disagreement) ||
      !OUTCOMES.every(key => nullable(row.disagreement[key], fraction)))) throw new Error('Invalid model disagreement.');
  if (row.training !== null) {
    const training = row.training;
    const diagnostics = training?.chronologyExclusions;
    const quality = training?.adapterQuality;
    if (!isObject(training) || !list(training.admittedEventIds) ||
        new Set(training.admittedEventIds).size !== training.admittedEventIds.length ||
        training.admittedEventIds.includes(row.target?.eventId) ||
        !optionalList(diagnostics?.declaredPhaseConflictEventIds) ||
        !optionalList(diagnostics?.declaredAthleteTeamConflictEventIds) ||
        !optionalList(quality?.strictConflictingEventIds) || !optionalList(quality?.retrospectiveConflictingEventIds)) {
      throw new Error('Invalid training evidence diagnostics.');
    }
  }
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
