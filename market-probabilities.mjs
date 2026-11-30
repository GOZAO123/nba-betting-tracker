import { projectPlayerMarkets } from './player-projection.mjs';
import { poissonProbabilities, roundedNormalProbabilities } from './market-count-distributions.mjs';

const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const CATEGORIES = ['over', 'under', 'push'];
const TOLERANCE = 1e-12;
const CONFIG = {
  P0: {
    version: 'empirical-geometric-v1', window: 'last20', minimumValid: 12, minimumCoverage: 0.75,
    priorStrength: 4, geometricDecay: 0.5
  },
  P1: {
    version: 'rounded-normal-v1', dispersionWindow: 'last20', minimumDispersionSample: 2,
    experimentalSigmaFloor: 0.5, boundary: 'round_then_fold_negative_counts_into_zero'
  },
  P2: { version: 'poisson-mode-sum-v1', maximumRate: 10000, relativeTailFloor: 1e-300 }
};
const ASSUMPTIONS = {
  P0: 'Recent appearances represent the comparison sample. The fixed geometric prior adds weight to feasible count outcomes.',
  P1: 'The point projection is the underlying normal location. Rounding and the lower boundary change its mean. Historical spread is descriptive.',
  P2: 'The conditional mean and variance are both the projected rate. Evaluate low-count markets such as 3PT separately.'
};
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const nonnegative = value => Number.isFinite(value) && value >= 0;
const isLine = value => typeof value === 'number' && value >= 0 && Number.isSafeInteger(value * 2);

function sameOutput(expected, actual) {
  if (expected === actual) return true;
  if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object' ||
      Array.isArray(expected) !== Array.isArray(actual) ||
      Object.keys(expected).length !== Object.keys(actual).length) return false;
  return Object.keys(expected).every(key => Object.hasOwn(actual, key) && sameOutput(expected[key], actual[key]));
}

function readProfile(profile) {
  const { identity, cutoff, season, appearances } = profile ?? {};
  const retrospective = profile?.evidenceMode === 'retrospective_chronological';
  if (profile?.schemaVersion !== 1 || !isId(identity?.athleteId) ||
      (identity.teamId !== null && !isId(identity.teamId)) || !isTime(cutoff) ||
      !Number.isInteger(season) || season < 1947 || season > 9999 || !Array.isArray(appearances) ||
      (retrospective ? profile.pointInTimeVerified !== false
        : profile.evidenceMode !== undefined || profile.pointInTimeVerified !== undefined)) {
    throw new TypeError('Expected a published version 1 statistical profile and valid provenance.');
  }
  const eventIds = new Set();
  let previous = null;
  for (const row of appearances) {
    const completion = retrospective ? row?.finalAt : row?.completedAt;
    if (!isId(row?.id) || eventIds.has(row.id) || !isTime(row.date) ||
        !isTime(completion) || completion < row.date || completion >= cutoff ||
        (identity.teamId !== null && row.teamId !== identity.teamId) ||
        (retrospective && (Object.hasOwn(row, 'completedAt') ||
          (row.observedAt !== null && (!isTime(row.observedAt) || row.observedAt < completion)) ||
          (row.availableAt !== null && (!isTime(row.availableAt) || row.availableAt < completion ||
            row.availableAt >= cutoff || (row.observedAt !== null && row.availableAt > row.observedAt))))) ||
        (previous && (row.date < previous.date || (row.date === previous.date && row.id < previous.id)))) {
      throw new TypeError('Invalid admitted event history or chronology.');
    }
    eventIds.add(row.id);
    previous = row;
  }
  for (const size of [5, 10, 20]) {
    const window = profile.windows?.['last' + size];
    const expected = appearances.slice(-size).map(row => row.id);
    if (!sameOutput(expected, window?.eventIds) || window.appearanceCount !== expected.length) {
      throw new TypeError('Appearance windows do not match admitted history.');
    }
  }
  const recent = profile.windows.last5.appearanceCount;
  const preceding = profile.windows.last20.appearanceCount - recent;
  const trends = profile.trends;
  const validSignal = (signal, maximum) => ['recent', 'baseline'].every((side, index) => {
    const count = signal?.[side + 'SampleSize'];
    const value = signal?.[side + 'Value'];
    return isCount(count) && count <= [recent, preceding][index] &&
      (count ? nonnegative(value) && value <= maximum : value === null);
  });
  const maximumRatePer36 = Number.MAX_SAFE_INTEGER * 60 * 36;
  if (trends?.recentAppearances !== recent || trends.baselineAppearances !== preceding ||
      !validSignal(trends.minutes, 60) || trends.minutes.recentSampleSize !== profile.windows.last5.minutes?.validSampleSize ||
      !MARKETS.every(market => validSignal(trends.productionPer36?.[market], maximumRatePer36) &&
        trends.productionPer36[market].recentSampleSize === profile.windows.last5.markets?.[market]?.productionRate?.sampleSize)) {
    throw new TypeError('Invalid projection window signals.');
  }
  return { eventIds, retrospective };
}

function readLine(input, market) {
  if (!Object.hasOwn(input, market)) return null;
  const line = input[market];
  if (!isRecord(line) || !isLine(line.value) || !['synthetic_research', 'observed_bookmaker'].includes(line.kind)) {
    throw new TypeError('Expected an explicit supported line and source kind for ' + market + '.');
  }
  return { value: line.value, kind: line.kind };
}

function historyFor(window, market, line) {
  const row = window.markets?.[market];
  const n = row?.validSampleSize;
  const { appearanceCount } = window;
  if (!isCount(n) || n > appearanceCount || row.missingStatistics !== appearanceCount - n ||
      (n ? !nonnegative(row.mean) || row.mean > Number.MAX_SAFE_INTEGER : row.mean !== null) ||
      ![row.sampleVariance, row.sampleStandardDeviation].every(value => value === null || nonnegative(value)) ||
      (n < 2 && (row.sampleVariance !== null || row.sampleStandardDeviation !== null)) ||
      (row.sampleVariance !== null && row.sampleStandardDeviation !== null &&
        Math.abs(Math.sqrt(row.sampleVariance) - row.sampleStandardDeviation) >
          TOLERANCE * Math.max(1, row.sampleStandardDeviation))) {
    throw new TypeError('Invalid historical summary for ' + market + '.');
  }
  const quotient = (a, b) => a !== null && b > 0 && Number.isFinite(a / b) ? a / b : null;
  const analysis = row.lineAnalysis;
  let counts = null;
  if (line && analysis != null) {
    if (analysis.line !== line.value || analysis.validSampleSize !== n ||
        !CATEGORIES.every(key => isCount(analysis[key])) || analysis.over + analysis.under + analysis.push !== n ||
        (!Number.isInteger(line.value) && analysis.push !== 0) || (line.value === 0 && analysis.under !== 0)) {
      throw new TypeError('Historical line counts are incompatible for ' + market + '.');
    }
    counts = Object.fromEntries(CATEGORIES.map(key => [key, analysis[key]]));
  }
  return {
    window: 'last20', requestedAppearances: 20, appearanceCount, validSampleSize: n,
    coverage: appearanceCount ? n / appearanceCount : null,
    completeness: row.completeness,
    mean: row.mean, sampleVariance: row.sampleVariance, sampleStandardDeviation: row.sampleStandardDeviation,
    counts,
    rawFrequencies: counts && n ? Object.fromEntries(CATEGORIES.map(key => [key, counts[key] / n])) : null,
    varianceToMean: quotient(row.sampleVariance, row.mean),
    meanToVariance: quotient(row.mean, row.sampleVariance)
  };
}

function empiricalProbabilities(history, line) {
  const { priorStrength, geometricDecay } = CONFIG.P0;
  const over = geometricDecay ** (Math.floor(line) + 1);
  const push = Number.isInteger(line) ? (1 - geometricDecay) * geometricDecay ** line : 0;
  const under = line === 0 ? 0 : 1 - over - push;
  const prior = { over, under, push };
  return Object.fromEntries(CATEGORIES.map(key => [
    key, (history.counts[key] + priorStrength * prior[key]) / (history.validSampleSize + priorStrength)
  ]));
}

function estimate(id, reasons, compute) {
  const probabilities = reasons.length ? null : compute();
  const valid = probabilities === null || (
    CATEGORIES.every(key => nonnegative(probabilities[key]) && probabilities[key] <= 1) &&
    Math.abs(CATEGORIES.reduce((sum, key) => sum + probabilities[key], 0) - 1) <= TOLERANCE
  );
  return {
    modelId: id, modelVersion: CONFIG[id].version, eligible: probabilities !== null && valid,
    reasons: valid ? reasons : ['numerical_failure'],
    probabilities: valid ? probabilities : null
  };
}

function disagreement(models) {
  const available = Object.values(models).filter(model => model.eligible);
  return Object.fromEntries(CATEGORIES.map(category => {
    const values = available.map(model => model.probabilities[category]);
    return [category, values.length >= 2 ? Math.max(...values) - Math.min(...values) : null];
  }));
}

export function estimateMarketProbabilities({ profile, lines, projection, target = null }) {
  const { eventIds, retrospective } = readProfile(profile);
  if (!isRecord(lines) || Object.keys(lines).some(market => !MARKETS.includes(market))) {
    throw new TypeError('Expected a map of explicitly supplied supported market lines.');
  }
  if (target !== null && (!isRecord(target) || !isId(target.eventId) || !isTime(target.startAt) ||
      target.startAt <= profile.cutoff || eventIds.has(target.eventId) ||
      (Object.hasOwn(target, 'athleteId') && target.athleteId !== profile.identity.athleteId) ||
      (Object.hasOwn(target, 'teamId') && target.teamId !== profile.identity.teamId) ||
      (Object.hasOwn(target, 'season') && target.season !== profile.season))) {
    throw new TypeError('Target must be a distinct event starting after cutoff.');
  }
  const derived = projectPlayerMarkets(profile);
  if (projection !== undefined && !sameOutput(derived, projection)) {
    throw new TypeError('Supplied projection does not match the statistical profile.');
  }
  const markets = Object.fromEntries(MARKETS.map(market => {
    const line = readLine(lines, market);
    const history = historyFor(profile.windows.last20, market, line);
    const point = derived.markets[market];
    if ((point.eligible && !nonnegative(point.projection)) || (!point.eligible && point.projection !== null)) {
      throw new TypeError('Invalid point projection for ' + market + '.');
    }
    const p0Reasons = [];
    if (!history.counts) p0Reasons.push('historical_line_counts_unavailable');
    if (history.validSampleSize < CONFIG.P0.minimumValid) p0Reasons.push('insufficient_valid_history');
    if ((history.coverage ?? 0) < CONFIG.P0.minimumCoverage) p0Reasons.push('insufficient_history_coverage');
    const pointReasons = point.eligible ? [] : ['point_projection_ineligible', ...point.reasons];
    const sigma = history.sampleStandardDeviation;
    const dispersionMissing = sigma === null || history.validSampleSize < CONFIG.P1.minimumDispersionSample;
    const effectiveSigma = dispersionMissing ? null : Math.max(sigma, CONFIG.P1.experimentalSigmaFloor);
    const reasonsFor = reasons => line ? reasons : ['line_not_supplied'];
    const models = {
      P0: estimate('P0', reasonsFor(p0Reasons), () => empiricalProbabilities(history, line.value)),
      P1: {
        ...estimate('P1', reasonsFor(dispersionMissing ? [...pointReasons, 'historical_dispersion_unavailable'] : pointReasons),
          () => roundedNormalProbabilities(point.projection, effectiveSigma, line.value)),
        normalLocation: point.projection, effectiveSigma,
        sigmaFloorApplied: effectiveSigma !== null && effectiveSigma > sigma
      },
      P2: {
        ...estimate('P2', reasonsFor(point.projection > CONFIG.P2.maximumRate ? ['rate_outside_numerical_domain'] : pointReasons),
          () => poissonProbabilities(point.projection, line.value, CONFIG.P2.relativeTailFloor)),
        rate: point.projection
      }
    };
    return [market, {
      line, history, pointProjection: point.projection, pointProjectionEligible: point.eligible,
      pointProjectionReasons: [...point.reasons], models, disagreement: disagreement(models)
    }];
  }));
  return {
    schemaVersion: 1, cutoff: profile.cutoff, identity: { ...profile.identity }, season: profile.season,
    target: target ? { eventId: target.eventId, startAt: target.startAt } : null,
    evidence: {
      mode: retrospective ? 'retrospective_chronological' : 'strict_point_in_time',
      pointInTimeVerified: retrospective ? false : null,
      authenticity: 'upstream_caller_responsibility'
    },
    admittedEventIds: [...eventIds],
    trainingEvidence: profile.appearances.map(row => retrospective
      ? { eventId: row.id, finalAt: row.finalAt, observedAt: row.observedAt, availableAt: row.availableAt }
      : { eventId: row.id, completionAndAvailabilityBound: row.completedAt }),
    recentEventIds: [...profile.windows.last20.eventIds],
    seasonHistoryCoverage: profile.seasonHistoryCoverage,
    projectionModelVersion: derived.modelVersion, projectionConfiguration: derived.configuration,
    probabilitySumTolerance: TOLERANCE, interpretation: 'experimental_uncalibrated',
    probabilityModels: Object.fromEntries(Object.keys(CONFIG).map(id => [
      id, { ...CONFIG[id], assumptions: ASSUMPTIONS[id] }
    ])),
    markets
  };
}
