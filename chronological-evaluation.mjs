import { adaptHistoricalEvidence } from './historical-evidence-adapter.mjs';
import { buildPlayerStatisticalFeatures, buildRetrospectivePlayerStatisticalFeatures } from './player-statistical-features.mjs';
import { projectPlayerMarkets } from './player-projection.mjs';
import { summarizeMarket } from './chronological-evaluation-metrics.mjs';

const COMPONENTS = {
  PTS: ['PTS'], REB: ['REB'], AST: ['AST'], '3PT': ['3PT'],
  PR: ['PTS', 'REB'], PA: ['PTS', 'AST'], RA: ['REB', 'AST'], PRA: ['PTS', 'REB', 'AST']
};
const MARKET_IDS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const MODEL_IDS = ['M0', 'M1', 'M2', 'M3'];
const M2 = Object.freeze({
  version: 'btMinutesAwareForecast-adjustedMean-v1',
  sampleCount: 12, recentCount: 4, minutesWeights: [0.65, 0.35],
  rateWeights: [0.7, 0.3], relativeMinuteBounds: [0.85, 1.15], absoluteMinuteBounds: [1, 48]
});
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const isSeason = value => Number.isInteger(value) && value >= 1947 && value <= 9999;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const compares = (a, b) => a < b ? -1 : a > b ? 1 : 0;
export const keyOf = ({ eventId, athleteId }) => eventId + ':' + athleteId;

function marketValue(stats, market) {
  const values = COMPONENTS[market].map(key => stats?.[key]);
  if (!values.every(isCount)) return null;
  const total = values.reduce((sum, value) => sum + value, 0);
  return isCount(total) ? total : null;
}

function readProtocol(protocol, modelSet) {
  const { phase, seasons, markets, period, targets, thresholds } = protocol;
  if (protocol.schemaVersion !== 1 || protocol.modelSet !== modelSet ||
      !['strict_point_in_time', 'retrospective_chronological'].includes(protocol.evidenceMode) ||
      !['synthetic', 'historical'].includes(protocol.datasetKind) ||
      protocol.cutoffPolicy !== 'explicit_pre_start' ||
      protocol.outcomePolicy !== 'verified_final_played_v1' ||
      !['regular', 'postseason', 'preseason', 'play-in'].includes(phase) ||
      !Array.isArray(seasons) || !seasons.length || !seasons.every(isSeason) ||
      new Set(seasons).size !== seasons.length ||
      !Array.isArray(markets) || !markets.length || !markets.every(market => MARKET_IDS.includes(market)) ||
      new Set(markets).size !== markets.length ||
      !isTime(period?.from) || !isTime(period?.until) || period.from >= period.until ||
      !Array.isArray(targets) ||
      !['minPairs', 'minGroupPairs', 'minPlayers', 'minTeams'].every(key => isCount(thresholds?.[key]) && thresholds[key] > 0)) {
    throw new TypeError('Invalid version 1 evaluation protocol.');
  }
  const events = new Map();
  const keys = new Set();
  for (const target of targets) {
    if (!isId(target?.athleteId) || !isId(target.eventId) || !isId(target.teamId) ||
        !seasons.includes(target.season) || !isTime(target.startAt) || !isTime(target.cutoff) ||
        target.startAt < period.from || target.startAt >= period.until || target.cutoff >= target.startAt) {
      throw new TypeError('Invalid target identity, season, or cutoff.');
    }
    const key = keyOf(target);
    if (keys.has(key)) throw new TypeError('Duplicate or contradictory athlete/event target: ' + key);
    keys.add(key);
    const previous = events.get(target.eventId);
    if (previous && (previous.startAt !== target.startAt || previous.season !== target.season)) {
      throw new TypeError('Contradictory target event: ' + target.eventId);
    }
    const event = previous ?? { startAt: target.startAt, season: target.season, teams: new Set() };
    event.teams.add(target.teamId);
    if (event.teams.size > 2) throw new TypeError('More than two teams for target event: ' + target.eventId);
    events.set(target.eventId, event);
  }
  return { events, keys };
}

export function coverageStatus(attestation, appearances) {
  if (attestation == null) return { status: 'unknown', acceptedRecentCount: appearances.length };
  if (!['complete', 'known_incomplete', 'unknown'].includes(attestation.status)) {
    throw new TypeError('Invalid archive completeness status.');
  }
  if (attestation.status === 'unknown') return { status: 'unknown', acceptedRecentCount: appearances.length };
  const expected = attestation.appearanceIds;
  if (typeof attestation.sourceRef !== 'string' || !attestation.sourceRef.trim() || !Array.isArray(expected) ||
      expected.length > 20 || !expected.every(isId) || new Set(expected).size !== expected.length) {
    throw new TypeError('Expected archive source reference and ordered appearance IDs.');
  }
  const actual = appearances.map(row => row.id);
  const agrees = expected.length === actual.length && expected.every((id, i) => id === actual[i]);
  return {
    status: attestation.status === 'complete' && agrees ? 'complete_verified' : 'known_incomplete',
    sourceRef: attestation.sourceRef, expectedAppearanceIds: [...expected], acceptedRecentCount: actual.length,
    missingEventIds: expected.filter(id => !actual.includes(id)),
    unexpectedEventIds: actual.filter(id => !expected.includes(id)), orderedHistoryMatches: agrees
  };
}

export function trainingFor(target, protocol, evidence, events) {
  const strict = protocol.evidenceMode === 'strict_point_in_time';
  let excludedScopeOrTarget = 0;
  let missingRetrospectiveCompletion = 0;
  let separatelyScopedRetrospective = 0;
  let retrospectiveValuesKnownLate = 0;
  const candidates = evidence.filter(row => {
    const event = row?.event;
    const known = events.get(event?.id);
    if (event?.id === target.eventId || row?.result?.eventId === target.eventId ||
        (isSeason(event?.season) && !protocol.seasons.includes(event.season)) ||
        (known && (known.startAt !== event.startAt || known.season !== event.season ||
          !Array.isArray(event.teamIds) || [...known.teams].some(id => !event.teamIds.includes(id))))) {
      excludedScopeOrTarget++;
      return false;
    }
    if (strict) return true;
    if (row?.observation?.kind !== 'retrospective_download') {
      separatelyScopedRetrospective++;
      return false;
    }
    if (!isTime(event?.finalAt)) {
      missingRetrospectiveCompletion++;
      return false;
    }
    if (isTime(row.observation.availableAt) && row.observation.availableAt >= target.cutoff) {
      retrospectiveValuesKnownLate++;
      return false;
    }
    return true;
  });
  const adapted = adaptHistoricalEvidence({
    evidence: candidates, cutoff: target.cutoff, athleteId: target.athleteId, season: target.season, phase: protocol.phase
  });
  const records = strict ? adapted.featureInput.appearances : adapted.retrospectiveOnly.map(entry => entry.record);
  const profileForLines = lines => strict ? buildPlayerStatisticalFeatures({ ...adapted.featureInput, lines })
    : buildRetrospectivePlayerStatisticalFeatures({ ...adapted.featureInput, retrospectiveOnly: adapted.retrospectiveOnly, lines });
  const profile = profileForLines({});
  const byId = new Map(records.map(record => [record.id, record]));
  const appearances = profile.appearances.map(({ id }) => byId.get(id));
  return {
    appearances,
    profile,
    profileForLines,
    audit: {
      evidenceMode: protocol.evidenceMode, pointInTimeVerified: strict,
      excludedScopeOrTarget, missingRetrospectiveCompletion, separatelyScopedRetrospective, retrospectiveValuesKnownLate,
      adapterQuality: adapted.dataQuality,
      provenance: strict ? adapted.strictProvenance
        : adapted.retrospectiveOnly.map(({ record, ...provenance }) => ({ id: record.id, ...provenance })),
      records
    }
  };
}

function forecast(value, entries, reasons = []) {
  return { value, trainingEventIds: entries.map(entry => entry.id), reasons };
}

function meanForecast(appearances, market, size) {
  const rows = appearances.slice(-size);
  const values = rows.map(row => marketValue(row.stats, market));
  if (rows.length !== size) return forecast(null, rows, ['insufficient_appearances']);
  if (values.includes(null)) return forecast(null, rows, ['missing_market_values_in_window']);
  return forecast(values.reduce((sum, value) => sum + value, 0) / size, rows);
}

export function marketTrainingRows(appearances, market) {
  return appearances.map(row => ({
    id: row.id, value: marketValue(row.stats, market), minutes: row.stats?.MIN
  })).filter(row => row.value !== null).slice(-M2.sampleCount);
}

export function minutesAwareAdjustedMean(rows) {
  if (rows.length !== M2.sampleCount) return { value: null, reasons: ['insufficient_valid_market_values'] };
  if (rows.some(row => !Number.isFinite(row.minutes) || row.minutes <= 0 || row.minutes > 60)) {
    return { value: null, reasons: ['invalid_minutes_in_last_12_market_values'] };
  }

  // Point estimate from btMinutesAwareForecast in index.html. Its probability is outside this protocol.
  const recent = rows.slice(-M2.recentCount);
  const sum = (arr, key) => arr.reduce((total, row) => total + row[key], 0);
  const totalMinutes = sum(rows, 'minutes');
  const recentMinutes = sum(recent, 'minutes');
  const m12 = totalMinutes / M2.sampleCount;
  const m4 = recentMinutes / M2.recentCount;
  const [low, high] = M2.relativeMinuteBounds;
  const [floor, ceiling] = M2.absoluteMinuteBounds;
  const nextMinutes = Math.min(ceiling, Math.max(floor, Math.max(low * m12,
    Math.min(high * m12, M2.minutesWeights[0] * m12 + M2.minutesWeights[1] * m4))));
  const rate12 = sum(rows, 'value') / totalMinutes;
  const rate4 = sum(recent, 'value') / recentMinutes;
  const value = nextMinutes * (M2.rateWeights[0] * rate12 + M2.rateWeights[1] * rate4);
  return { value, reasons: [] };
}

function minutesAwareForecast(appearances, market) {
  const rows = marketTrainingRows(appearances, market);
  const { value, reasons } = minutesAwareAdjustedMean(rows);
  if (reasons.length) return forecast(null, rows, reasons);
  return Number.isFinite(value) ? forecast(value, rows) : forecast(null, rows, ['nonfinite_adjusted_mean']);
}

function targetForecast(target, protocol, evidence, attestation, events) {
  const training = trainingFor(target, protocol, evidence, events);
  const { appearances } = training;
  const challenger = projectPlayerMarkets(training.profile);
  const challengerWindow = appearances.slice(-20);
  return {
    target: { ...target },
    archiveCoverage: coverageStatus(attestation, appearances.slice(-20)),
    training: training.audit,
    forecasts: Object.fromEntries(protocol.markets.map(market => [
      market, {
        M0: meanForecast(appearances, market, 20),
        M1: meanForecast(appearances, market, 5),
        M2: minutesAwareForecast(appearances, market),
        M3: forecast(challenger.markets[market].projection, challengerWindow, challenger.markets[market].reasons)
      }
    ])),
    challenger
  };
}

export function outcomeFor(rows, target, phase, knownTeams) {
  if (!rows.length) return { status: 'missing_outcome' };
  const states = rows.map(row => {
    const { event, result } = row ?? {};
    if (event?.id !== target.eventId || (result != null &&
        (result.eventId !== target.eventId || result.athleteId !== target.athleteId || result.teamId !== target.teamId)) ||
        !Array.isArray(event.teamIds) || event.teamIds.length !== 2 || !event.teamIds.every(isId) ||
        event.teamIds[0] === event.teamIds[1] || [...knownTeams].some(id => !event.teamIds.includes(id)) ||
        event.phase !== phase || event.season !== target.season) return { status: 'identity_mismatch' };
    if (event.status === 'postponed') return { status: 'postponed' };
    if (event.startAt !== target.startAt) return { status: 'identity_mismatch' };
    if (event.status !== 'final' || result?.status !== 'final') return { status: 'incomplete' };
    if (event.finalAt != null && (!isTime(event.finalAt) || event.finalAt < event.startAt)) return { status: 'invalid_completion' };
    const stats = result.stats;
    if (stats != null && (typeof stats !== 'object' || Array.isArray(stats))) return { status: 'invalid_statistics' };
    const fields = Object.fromEntries(MARKET_IDS.slice(0, 4).map(key => [key, stats?.[key] ?? null]));
    if (result.participation === 'dnp') {
      const contradictory = [...Object.values(fields), stats?.MIN].some(value => value != null && value !== 0);
      return { status: contradictory ? 'conflicting_result' : 'dnp' };
    }
    if (result.participation !== 'played') return { status: 'unverified_participation' };
    return { status: 'played', fields };
  });
  if (states.some(state => state.status === 'identity_mismatch')) return { status: 'identity_mismatch' };
  if (states.some(state => state.status === 'conflicting_result')) return { status: 'conflicting_result' };
  const finalTimes = rows.map(row => row?.event?.finalAt).filter(time => time != null);
  const opponentSets = rows.map(row => JSON.stringify([...row.event.teamIds].sort()));
  return new Set(states.map(state => JSON.stringify(state))).size > 1 ||
    new Set(finalTimes).size > 1 || new Set(opponentSets).size > 1
    ? { status: 'conflicting_result' } : states[0];
}

export function marketOutcome(outcome, market) {
  if (outcome.status !== 'played') return { status: outcome.status, value: null };
  const value = marketValue(outcome.fields, market);
  if (value !== null) return { status: 'eligible', value };
  const missing = COMPONENTS[market].some(key => outcome.fields[key] === null);
  return { status: missing ? 'missing_statistics' : 'invalid_statistics', value: null };
}

export function indexEnvelopes(entries, keys, field) {
  const index = new Map();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (!keys.has(key) || index.has(key)) throw new TypeError('Unexpected or duplicate ' + field + ' envelope: ' + key);
    index.set(key, entry[field]);
  }
  return index;
}

export function prepareChronologicalInputs({ protocol, historyByAthlete, outcomes = [], archiveCoverage = [] }, modelSet) {
  // Inputs are finite JSON data. Store a detached copy without rewriting the evidence or its values.
  const input = JSON.parse(JSON.stringify({ protocol, historyByAthlete, outcomes, archiveCoverage }, (_key, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new TypeError('Input numbers must be finite.');
    return value;
  }));
  if (!input.historyByAthlete || typeof input.historyByAthlete !== 'object' || Array.isArray(input.historyByAthlete) ||
      Object.entries(input.historyByAthlete).some(([id, rows]) => !isId(id) || !Array.isArray(rows)) ||
      !Array.isArray(input.outcomes) || !Array.isArray(input.archiveCoverage)) {
    throw new TypeError('Expected athlete-scoped history and arrays of outcome and archive envelopes.');
  }
  const config = input.protocol;
  const { events, keys } = readProtocol(config, modelSet);
  const ordered = [...config.targets].sort((a, b) => a.startAt - b.startAt ||
    compares(a.eventId, b.eventId) || compares(a.athleteId, b.athleteId));
  return { input, config, events, keys, ordered };
}

export function evaluatePlayerProjections(options) {
  const { input, config, events, keys, ordered } = prepareChronologicalInputs(options, 'point-v1');
  const coverage = indexEnvelopes(input.archiveCoverage, keys, 'attestation');
  const forecasts = ordered.map(target => targetForecast(target, config,
    Object.hasOwn(input.historyByAthlete, target.athleteId) ? input.historyByAthlete[target.athleteId] : [],
    coverage.get(keyOf(target)), events));

  // Treat verified target outcomes as a separate feed. They are never used by targetForecast.
  const outcomeIndex = indexEnvelopes(input.outcomes, keys, 'evidence');
  const targets = forecasts.map(row => {
    const evidence = outcomeIndex.get(keyOf(row.target)) ?? [];
    if (!Array.isArray(evidence)) throw new TypeError('Expected outcome evidence array.');
    const actual = outcomeFor(evidence, row.target, config.phase, events.get(row.target.eventId).teams);
    return {
      ...row,
      actuals: Object.fromEntries(config.markets.map(market => [market, marketOutcome(actual, market)]))
    };
  });
  const model = projectPlayerMarkets(buildPlayerStatisticalFeatures({
    appearances: [], cutoff: 0, athleteId: 'configuration', season: config.seasons[0]
  }));
  return {
    schemaVersion: 1,
    evidenceMode: config.evidenceMode,
    pointInTimeVerified: config.evidenceMode === 'strict_point_in_time',
    datasetKind: config.datasetKind,
    interpretation: config.datasetKind === 'synthetic' ? 'software_validation_only' : 'descriptive_historical_evaluation',
    protocol: config,
    models: {
      M0: { version: 'historical-mean-v1', appearanceWindow: 20, minimumValid: 20 },
      M1: { version: 'recent-mean-v1', appearanceWindow: 5, minimumValid: 5 },
      M2: structuredClone(M2),
      M3: { version: model.modelVersion, configuration: model.configuration }
    },
    targets,
    archiveCoverageSummary: Object.fromEntries(['complete_verified', 'known_incomplete', 'unknown'].map(status => [
      status, targets.filter(row => row.archiveCoverage.status === status).length
    ])),
    metrics: Object.fromEntries(config.markets.map(market => [
      market, summarizeMarket(targets.map(row => ({
        target: row.target, actual: row.actuals[market], forecasts: row.forecasts[market]
      })), MODEL_IDS, config.thresholds)
    ])),
    sourceEvidence: { historyByAthlete: input.historyByAthlete, outcomes: input.outcomes, archiveCoverage: input.archiveCoverage }
  };
}
