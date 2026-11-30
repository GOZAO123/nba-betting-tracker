import {
  coverageStatus, indexEnvelopes, keyOf, marketOutcome, outcomeFor, prepareChronologicalInputs, trainingFor
} from './chronological-evaluation.mjs';
import { buildPlayerStatisticalFeatures } from './player-statistical-features.mjs';
import { estimateMarketProbabilities } from './market-probabilities.mjs';
import { LEGACY_VERSION, legacyProbabilityForecasts } from './legacy-probability-comparators.mjs';
import { SCORING, scoreProbability, summarizeProbabilityStratum } from './probability-evaluation-metrics.mjs';

const MODEL_IDS = ['P0', 'P1', 'P2', 'B0', 'B1', 'R0'];
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const suppliedString = value => typeof value === 'string' && value.trim().length > 0;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function readObservations(protocol, keys) {
  if (protocol.linePolicy !== 'predeclared_supplied_v1' || !Array.isArray(protocol.lineObservations)) {
    throw new TypeError('Expected predeclared line observations and policy.');
  }
  const indexed = new Map();
  const ids = new Set();
  const definitions = new Set();
  for (const observation of protocol.lineObservations) {
    const { observationId, market, line } = observation ?? {};
    if (!isId(observationId) || ids.has(observationId) || !keys.has(keyOf(observation)) ||
        !protocol.markets.includes(market)) throw new TypeError('Invalid or duplicate observation identity.');
    if (line !== null && (!line || typeof line !== 'object' || Array.isArray(line) ||
        typeof line.value !== 'number' || line.value < 0 || !Number.isSafeInteger(2 * line.value) ||
        !['synthetic_research', 'observed_bookmaker'].includes(line.kind) ||
        (line.observedAt != null && !isTime(line.observedAt)) ||
        (line.sourceId != null && !suppliedString(line.sourceId)) ||
        (line.availabilityRef != null && !suppliedString(line.availabilityRef)) ||
        (line.sourceEventId != null && !isId(line.sourceEventId)) ||
        (line.originalLine != null && !['number', 'string'].includes(typeof line.originalLine)))) {
      throw new TypeError('Invalid market line or provenance.');
    }
    const identity = JSON.stringify([keyOf(observation), market, line?.value, line?.kind,
      line?.sourceId, line?.observedAt]);
    if (definitions.has(identity)) throw new TypeError('Duplicate market-line observation.');
    definitions.add(identity);
    ids.add(observationId);
    const targetKey = keyOf(observation);
    if (!indexed.has(targetKey)) indexed.set(targetKey, []);
    indexed.get(targetKey).push(observation);
  }
  return indexed;
}

export function checkLine(line, target, admitted, strict) {
  if (line === null) return { status: 'line_missing', provenanceStatus: 'not_supplied' };
  const supported = line.kind === 'synthetic_research' || Boolean(line.sourceId && isTime(line.observedAt) && line.availabilityRef);
  const provenanceStatus = line.kind === 'synthetic_research' ? 'declared_synthetic'
    : supported ? 'caller_attested_observation' : 'missing_or_unverified';
  const original = line.originalLine;
  const originalNumeric = typeof original === 'number' || (typeof original === 'string' && /^\d+(?:\.\d+)?$/.test(original.trim()));
  let status = 'eligible';
  if (line.sourceEventId != null && line.sourceEventId !== target.eventId) status = 'line_event_mismatch';
  else if (originalNumeric && Number(original) !== line.value) status = 'original_line_mismatch';
  else if (line.observedAt != null && line.observedAt >= target.cutoff) status = 'line_at_or_after_cutoff';
  else if (line.derivedFromEventIds != null && (!Array.isArray(line.derivedFromEventIds) ||
      line.derivedFromEventIds.some(id => !admitted.has(id)))) status = 'line_uses_ineligible_history';
  else if (line.derivation === 'target_outcome') status = 'line_uses_ineligible_history';
  else if (strict && !supported) status = 'strict_line_availability_unverified';
  return { status, provenanceStatus };
}

function modelsFor(config) {
  const profile = buildPlayerStatisticalFeatures({ appearances: [], cutoff: 0, athleteId: 'configuration', season: config.seasons[0] });
  const published = estimateMarketProbabilities({ profile, lines: {} });
  const models = {
    ...published.probabilityModels,
    B0: { version: LEGACY_VERSION.B0, source: 'index.html#btNextForecast', trainingCount: 12,
      lineRule: 'floor_median_plus_half', normalWeight: 0.55, empiricalWeight: 0.45,
      empiricalPrior: [2, 2], sigmaFloor: 1, probabilityBounds: [0.02, 0.98] },
    B1: { version: LEGACY_VERSION.B1, source: 'index.html#btMinutesAwareForecast', trainingCount: 12,
      recentMinutesCount: 4, minutesWeights: [0.65, 0.35], rateWeights: [0.7, 0.3],
      relativeMinutesBounds: [0.85, 1.15], absoluteMinutesBounds: [1, 48], adjustmentWeight: 0.35,
      sigmaFloor: 1, probabilityBounds: [0.02, 0.98], lineRule: 'same_as_B0' },
    R0: { version: LEGACY_VERSION.R0, pOver: 0.5, lineRule: 'half_point_only' }
  };
  if (Object.keys(config.modelVersions ?? {}).length !== MODEL_IDS.length ||
      MODEL_IDS.some(id => config.modelVersions?.[id] !== models[id].version)) {
    throw new TypeError('Protocol model versions must match the frozen probability model set.');
  }
  return { models, projectionConfiguration: published.projectionConfiguration };
}

function issueForecasts(observations, target, training, strict) {
  const admitted = new Set(training.appearances.map(row => row.id));
  const checked = observations.map(observation => ({ ...observation, check: checkLine(observation.line, target, admitted, strict) }));
  // Batch different markets together. Multiple observations for one market use separate feature calls.
  const groups = [];
  for (const row of checked.filter(row => row.check.status === 'eligible')) {
    let group = groups.find(item => !Object.hasOwn(item.lines, row.market));
    if (!group) {
      group = { lines: {}, observations: [] };
      groups.push(group);
    }
    group.lines[row.market] = row.line;
    group.observations.push(row);
  }
  const estimates = new Map();
  for (const group of groups) {
    const numericLines = Object.fromEntries(Object.entries(group.lines).map(([market, line]) => [market, line.value]));
    const probability = estimateMarketProbabilities({
      profile: training.profileForLines(numericLines), lines: group.lines,
      target: { eventId: target.eventId, startAt: target.startAt }
    });
    for (const row of group.observations) estimates.set(row.observationId, probability);
  }
  return checked.map(row => {
    const { status, provenanceStatus } = row.check;
    const probability = estimates.get(row.observationId);
    const published = probability?.markets[row.market];
    const forecasts = Object.fromEntries(['P0', 'P1', 'P2'].map(id => {
      const model = published?.models[id];
      return [id, model ? { ...model, trainingEventIds: [...probability.recentEventIds] }
        : { eligible: false, reasons: [status], probabilities: null, trainingEventIds: [] }];
    }));
    for (const [id, model] of Object.entries(legacyProbabilityForecasts(training.appearances, row.market, row.line,
      status === 'eligible' ? null : status))) forecasts[id] = { ...model, eligible: model.probabilities !== null };
    return {
      observationId: row.observationId, market: row.market, line: row.line,
      lineType: !row.line ? 'untyped' : Number.isInteger(row.line.value) ? 'integer' : 'half_point',
      lineStatus: status, provenanceStatus,
      history: published?.history ?? null, pointProjection: published?.pointProjection ?? null, forecasts
    };
  });
}

function stratify(rows, config) {
  return Object.fromEntries(config.markets.map(market => {
    const groups = new Map();
    for (const row of rows.filter(row => row.market === market)) {
      const kind = row.line?.kind ?? 'not_supplied';
      const key = row.lineType + ':' + kind + ':' + row.provenanceStatus;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    return [market, Object.fromEntries([...groups].sort(([a], [b]) => compare(a, b)).map(([key, group]) => [
      key, summarizeProbabilityStratum(group, MODEL_IDS, config.thresholds, group[0].lineType)
    ]))];
  }));
}

export function evaluateMarketProbabilities(options) {
  const { input, config, events, keys, ordered } = prepareChronologicalInputs(options, 'probability-v1');
  const modelConfig = modelsFor(config);
  const byTarget = readObservations(config, keys);
  const archive = indexEnvelopes(input.archiveCoverage, keys, 'attestation');
  const strict = config.evidenceMode === 'strict_point_in_time';
  const forecasts = ordered.map((target, targetIndex) => {
    const key = keyOf(target);
    const training = trainingFor(target, config, Object.hasOwn(input.historyByAthlete, target.athleteId)
      ? input.historyByAthlete[target.athleteId] : [], events);
    const observations = [...(byTarget.get(key) ?? [])];
    for (const market of config.markets) {
      if (!observations.some(observation => observation.market === market)) {
        observations.push({ observationId: 'missing:' + targetIndex + ':' + market, market, line: null });
      }
    }
    return {
      target, archiveCoverage: coverageStatus(archive.get(key), training.appearances.slice(-20)),
      training: training.audit,
      observations: issueForecasts(observations.sort((a, b) => compare(a.observationId, b.observationId)), target, training, strict)
    };
  });

  // Final outcomes are processed only after every forecast is frozen.
  const outcomes = indexEnvelopes(input.outcomes, keys, 'evidence');
  const targets = forecasts.map(row => {
    const evidence = outcomes.get(keyOf(row.target)) ?? [];
    if (!Array.isArray(evidence)) throw new TypeError('Expected outcome evidence array.');
    const final = outcomeFor(evidence, row.target, config.phase, events.get(row.target.eventId).teams);
    return { ...row, observations: row.observations.map(observation => {
      const actual = marketOutcome(final, observation.market);
      const line = observation.line?.value;
      const category = actual.status !== 'eligible' || line === undefined ? null
        : actual.value > line ? 'over' : actual.value < line ? 'under' : 'push';
      const scores = Object.fromEntries(MODEL_IDS.map(id => [
        id, category === null || observation.forecasts[id].probabilities === null ? null
          : scoreProbability(observation.forecasts[id].probabilities, category, observation.lineType)
      ]));
      return { ...observation, actual: { ...actual, category }, scores };
    }) };
  });
  const rows = targets.flatMap(row => row.observations.map(observation => ({
    ...observation, target: row.target, archiveCoverageStatus: row.archiveCoverage.status
  })));
  return {
    schemaVersion: 1, protocol: config, datasetKind: config.datasetKind, evidenceMode: config.evidenceMode,
    pointInTimeVerified: strict ? null : false,
    interpretation: config.datasetKind === 'synthetic' ? 'software_validation_only' : 'descriptive_historical_evaluation',
    ...modelConfig, scoring: { ...SCORING }, targets,
    predeclaredTargetCount: targets.length,
    archiveCoverageSummary: Object.fromEntries(['complete_verified', 'known_incomplete', 'unknown'].map(status => [
      status, targets.filter(row => row.archiveCoverage.status === status).length
    ])),
    metrics: stratify(rows, config),
    sourceEvidence: { historyByAthlete: input.historyByAthlete, outcomes: input.outcomes, archiveCoverage: input.archiveCoverage },
    limitations: [
      'Source and line authenticity are the upstream caller’s responsibility.',
      'Retrospective results may include revisions with unknown historical availability.',
      'Repeated players, games, markets and line observations are correlated. Reporting floors are descriptive.'
    ]
  };
}
