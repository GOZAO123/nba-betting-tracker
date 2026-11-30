const CLASSES = ['over', 'under', 'push'];
const FLOOR = 1e-12;
const BIN_COUNT = 10;
const MIN_BIN_COUNT = 20;
const UPPER_BOUNDS = Array.from({ length: BIN_COUNT - 1 }, (_, i) => (i + 1) / BIN_COUNT);
export const SCORING = Object.freeze({
  binaryBrier: 'squared_over_probability_error', integerBrier: 'unscaled_three_class_squared_error',
  logLoss: 'negative_natural_log_of_realized_probability',
  sensitivityFloor: FLOOR, reliabilityBins: BIN_COUNT, minimumInterpretableBinCount: MIN_BIN_COUNT
});

export function scoreProbability(probabilities, actual, lineType) {
  const probability = probabilities[actual];
  const loss = value => value === 1 ? 0 : -Math.log(value);
  const categories = lineType === 'half_point' ? ['over'] : CLASSES;
  return {
    brier: categories.reduce((sum, key) => sum + (probabilities[key] - Number(key === actual)) ** 2, 0),
    logLoss: probability === 0 ? null : loss(probability),
    logLossStatus: probability === 0 ? 'infinite' : 'finite',
    sensitivityLogLoss: loss(Math.max(FLOOR, probability))
  };
}

export function reliabilityBins(observations) {
  const bins = Array.from({ length: BIN_COUNT }, () => ({ n: 0, predicted: 0, occurred: 0 }));
  for (const { probability, occurred } of observations) {
    const index = UPPER_BOUNDS.findIndex(upper => probability < upper);
    const bin = bins[index < 0 ? BIN_COUNT - 1 : index];
    bin.n++;
    bin.predicted += probability;
    bin.occurred += Number(occurred);
  }
  return bins.map(({ n, predicted, occurred }, index) => ({
    from: index / BIN_COUNT, until: (index + 1) / BIN_COUNT, includesUpper: index === BIN_COUNT - 1,
    count: n, averageProbability: n ? predicted / n : null, observedFrequency: n ? occurred / n : null,
    forecastMinusObserved: n ? (predicted - occurred) / n : null, interpretable: n >= MIN_BIN_COUNT
  }));
}

const divide = (sum, n) => n ? sum / n : null;
const distinctTargets = rows => new Set(rows.map(row => row.target.eventId + ':' + row.target.athleteId)).size;
function countBy(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Object.fromEntries([...counts].sort());
}

function aggregate(rows, id) {
  const scores = rows.map(row => row.scores[id]);
  const n = scores.length;
  const sum = key => scores.reduce((total, score) => total + score[key], 0);
  const infinite = scores.filter(score => score.logLossStatus === 'infinite').length;
  return {
    count: n, brier: divide(sum('brier'), n),
    exactLogLoss: {
      status: !n ? 'empty' : infinite ? 'infinite' : 'finite',
      infiniteCount: infinite, mean: infinite ? null : divide(sum('logLoss'), n)
    },
    sensitivityLogLoss: { floor: FLOOR, mean: divide(sum('sensitivityLogLoss'), n) }
  };
}

function comparison(rows, left, right) {
  const a = aggregate(rows, left);
  const b = aggregate(rows, right);
  const difference = (x, y) => x === null || y === null ? null : x - y;
  return {
    left: a, right: b,
    delta: {
      brier: difference(a.brier, b.brier),
      exactLogLoss: difference(a.exactLogLoss.mean, b.exactLogLoss.mean),
      exactLogLossStatus: !rows.length ? 'empty'
        : a.exactLogLoss.infiniteCount || b.exactLogLoss.infiniteCount ? 'nonfinite_comparison' : 'finite',
      sensitivityLogLoss: difference(a.sensitivityLogLoss.mean, b.sensitivityLogLoss.mean)
    }
  };
}

function balanced(rows, left, right, field, thresholds) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.target[field];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const summaries = Object.fromEntries([...groups].sort().map(([key, group]) => [
    key, { distinctTargetCount: distinctTargets(group), ...comparison(group, left, right) }
  ]));
  const included = Object.values(summaries).filter(group => group.distinctTargetCount >= thresholds.minGroupPairs);
  const minimum = field === 'teamId' ? thresholds.minTeams : thresholds.minPlayers;
  const floorMet = included.length >= minimum;
  const average = key => !floorMet || included.some(group => group.delta[key] === null) ? null
    : included.reduce((sum, group) => sum + group.delta[key], 0) / included.length;
  return {
    weighting: field === 'teamId' ? 'equal_team_weight_on_observation_mean_deltas'
      : 'equal_player_weight_on_observation_mean_deltas',
    groups: summaries, qualifyingGroups: included.length, reportingFloorMet: floorMet,
    equalWeightDelta: { brier: average('brier'), exactLogLoss: average('exactLogLoss'),
      sensitivityLogLoss: average('sensitivityLogLoss') }
  };
}

export function summarizeProbabilityStratum(rows, modelIds, thresholds, lineType) {
  const lines = rows.filter(row => row.lineStatus === 'eligible');
  const outcomes = lines.filter(row => row.actual.category !== null);
  const models = Object.fromEntries(modelIds.map(id => {
    const forecastCount = rows.filter(row => row.forecasts[id].probabilities !== null).length;
    const scored = rows.filter(row => row.scores[id] !== null);
    const categories = lineType === 'half_point' ? ['over'] : lineType === 'integer' ? CLASSES : [];
    return [id, {
      forecastCount, pairedEvaluationCount: scored.length, distinctScoredTargets: distinctTargets(scored),
      forecastCoverage: divide(forecastCount, rows.length), validLineForecastCoverage: divide(forecastCount, lines.length),
      eligibleOutcomeCoverage: divide(scored.length, outcomes.length),
      abstentionCount: rows.length - forecastCount,
      abstentionReasons: countBy(rows.flatMap(row => row.forecasts[id].reasons)),
      reportingFloorMet: distinctTargets(scored) >= thresholds.minPairs,
      scores: aggregate(scored, id),
      reliability: Object.fromEntries(categories.map(category => [category, reliabilityBins(scored.map(row => ({
        probability: row.forecasts[id].probabilities[category], occurred: row.actual.category === category
      })))]))
    }];
  }));
  const comparisons = {};
  for (const [i, left] of modelIds.entries()) for (const right of modelIds.slice(i + 1)) {
    if (lineType !== 'half_point' && (lineType !== 'integer' ||
        !left.startsWith('P') || !right.startsWith('P'))) continue;
    const paired = rows.filter(row => row.scores[left] !== null && row.scores[right] !== null);
    const n = distinctTargets(paired);
    comparisons[left + '-' + right] = {
      pairedCount: paired.length, distinctPairedTargets: n, reportingFloorMet: n >= thresholds.minPairs,
      observationIds: paired.map(row => row.observationId), ...comparison(paired, left, right),
      playerBalanced: balanced(paired, left, right, 'athleteId', thresholds),
      teamBalanced: balanced(paired, left, right, 'teamId', thresholds)
    };
  }
  return {
    predeclaredTargetCount: distinctTargets(rows), observationCount: rows.length, validMarketLineCount: lines.length,
    eligibleOutcomeCount: outcomes.length, missingOutcomeCount: rows.filter(row => row.actual.status === 'missing_outcome').length,
    dnpCount: rows.filter(row => row.actual.status === 'dnp').length,
    outcomeStatuses: countBy(rows.map(row => row.actual.status)), lineStatuses: countBy(rows.map(row => row.lineStatus)),
    archiveCoverage: countBy(rows.map(row => row.archiveCoverageStatus)),
    models, comparisons
  };
}
