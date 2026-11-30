const hasValue = value => value !== null;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sortedObject = entries => Object.fromEntries([...entries].sort(([a], [b]) => compare(a, b)));

function countBy(keys) {
  const counts = new Map();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return sortedObject(counts);
}

function errors(rows, model) {
  const n = rows.length;
  let absolute = 0;
  let squared = 0;
  let signed = 0;
  let scale = 0;
  const errorOf = row => row.forecasts[model].value - row.actual.value;
  for (const row of rows) {
    const error = errorOf(row);
    scale = Math.max(scale, Math.abs(error));
    absolute += Math.abs(error);
    squared += error ** 2;
    signed += error;
  }
  if (!n) return { mae: null, rmse: null, meanSignedError: null };
  // Only rescale extreme inputs when an ordinary sum would overflow.
  const scaledMean = transform => rows.reduce((sum, row) => sum + transform(errorOf(row) / scale), 0) / n;
  return {
    mae: Number.isFinite(absolute) ? absolute / n : scale * scaledMean(Math.abs),
    rmse: Number.isFinite(squared) ? Math.sqrt(squared / n) : scale * Math.sqrt(scaledMean(value => value ** 2)),
    meanSignedError: Number.isFinite(signed) ? signed / n : scale * scaledMean(value => value)
  };
}

function pairedErrors(rows, baseline) {
  const challenger = errors(rows, 'M3');
  const reference = errors(rows, baseline);
  return {
    challenger, baseline: reference,
    maeDelta: rows.length ? challenger.mae - reference.mae : null
  };
}

function byGroup(rows, identityField, baseline, thresholds, minimumGroups) {
  const groups = new Map();
  for (const row of rows) {
    const key = row.target[identityField];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const metrics = sortedObject([...groups].map(([key, group]) => [key, {
    pairedCount: group.length,
    meetsMinimum: group.length >= thresholds.minGroupPairs,
    ...pairedErrors(group, baseline)
  }]));
  const included = Object.values(metrics).filter(metric => metric.meetsMinimum);
  return {
    groups: metrics,
    weighting: identityField === 'teamId' ? 'equal_team_weight_on_target_mean_deltas' : 'equal_player_weight_on_target_mean_deltas',
    groupsMeetingMinimum: included.length,
    pairedCountInIncludedGroups: included.reduce((sum, group) => sum + group.pairedCount, 0),
    status: included.length >= minimumGroups ? 'meets_reporting_floor' : 'insufficient',
    equalWeightMaeDelta: included.length >= minimumGroups
      ? included.reduce((sum, group) => sum + group.maeDelta, 0) / included.length : null
  };
}

export function summarizeMarket(rows, modelIds, thresholds) {
  const outcomes = rows.filter(row => row.actual.status === 'eligible');
  const models = Object.fromEntries(modelIds.map(model => {
    const forecastCount = rows.filter(row => hasValue(row.forecasts[model].value)).length;
    const abstained = rows.filter(row => !hasValue(row.forecasts[model].value));
    const paired = outcomes.filter(row => hasValue(row.forecasts[model].value));
    return [model, {
      predeclaredCount: rows.length, eligibleOutcomeCount: outcomes.length,
      forecastCount, pairedCount: paired.length,
      coverage: rows.length ? forecastCount / rows.length : null,
      eligibleOutcomeCoverage: outcomes.length ? paired.length / outcomes.length : null,
      abstentionCount: abstained.length,
      abstentionReasons: countBy(abstained.flatMap(row => row.forecasts[model].reasons)),
      unavailableOutcomes: countBy(rows.filter(row => row.actual.status !== 'eligible').map(row => row.actual.status)),
      status: paired.length >= thresholds.minPairs ? 'meets_reporting_floor' : 'insufficient',
      ...errors(paired, model)
    }];
  }));
  const comparisons = Object.fromEntries(modelIds.filter(model => model !== 'M3').map(baseline => {
    const paired = outcomes.filter(row => hasValue(row.forecasts.M3.value) && hasValue(row.forecasts[baseline].value));
    return [baseline, {
      pairedCount: paired.length,
      status: paired.length >= thresholds.minPairs ? 'meets_reporting_floor' : 'insufficient',
      ...pairedErrors(paired, baseline),
      pairs: paired.map(row => ({
        athleteId: row.target.athleteId, eventId: row.target.eventId, teamId: row.target.teamId,
        absoluteErrorDelta: Math.abs(row.forecasts.M3.value - row.actual.value) -
          Math.abs(row.forecasts[baseline].value - row.actual.value)
      })),
      playerBalanced: byGroup(paired, 'athleteId', baseline, thresholds, thresholds.minPlayers),
      teamBalanced: byGroup(paired, 'teamId', baseline, thresholds, thresholds.minTeams)
    }];
  }));
  return { models, challengerComparisons: comparisons };
}
