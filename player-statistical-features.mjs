const COMPONENTS = Object.freeze({
  PTS: ['PTS'], REB: ['REB'], AST: ['AST'], '3PT': ['3PT'],
  PR: ['PTS', 'REB'], PA: ['PTS', 'AST'], RA: ['REB', 'AST'], PRA: ['PTS', 'REB', 'AST']
});
const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const BASE_MARKETS = MARKETS.slice(0, 4);
const MINIMUM_MINUTES = 1 / 60;

function isId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
}

function isSeason(value) {
  return Number.isInteger(value) && value >= 1947 && value <= 9999;
}

function normalize(row, quality, retrospective) {
  const stats = {};
  for (const market of BASE_MARKETS) {
    const value = row.stats?.[market];
    const valid = Number.isSafeInteger(value) && value >= 0;
    stats[market] = valid ? value : null;
    if (value != null && !valid) quality.invalidStatisticValues++;
  }
  for (const market of MARKETS.slice(4)) {
    const values = COMPONENTS[market].map(component => stats[component]);
    const total = values.every(value => value !== null)
      ? values.reduce((sum, value) => sum + value, 0)
      : null;
    stats[market] = Number.isSafeInteger(total) ? total : null;
    if (total !== null && stats[market] === null) quality.invalidStatisticValues++;
  }
  const minutes = row.stats?.MIN;
  const validMinutes = Number.isFinite(minutes) && minutes >= MINIMUM_MINUTES && minutes <= 60;
  if (minutes != null && !validMinutes) quality.invalidMinutesValues++;
  return {
    id: row.id, date: row.date, played: row.played,
    ...(retrospective ? { finalAt: row.finalAt, observedAt: row.observedAt, availableAt: row.availableAt }
      : { completedAt: row.completedAt }),
    season: row.season ?? null, teamId: isId(row.teamId) ? row.teamId : null,
    opponentId: isId(row.opponentId) ? row.opponentId : null,
    venue: ['home', 'away', 'neutral'].includes(row.venue) ? row.venue : null,
    minutes: validMinutes ? minutes : null, stats
  };
}

function collect(rows, cutoff, identity, quality, retrospective) {
  const events = new Map();
  const conflicts = new Set();
  for (const row of rows) {
    if (!isId(row?.id) || !isTimestamp(row.date) ||
        (row.season != null && !isSeason(row.season))) {
      quality.invalidRecords++;
      continue;
    }
    const completionBound = retrospective ? row.finalAt : row.completedAt;
    if (row.date >= cutoff || (isTimestamp(completionBound) && completionBound >= cutoff) ||
        (retrospective && isTimestamp(row.availableAt) && row.availableAt >= cutoff)) {
      quality.atOrAfterCutoff++;
      continue;
    }
    if (row.athleteId !== identity.athleteId ||
        (identity.teamId !== null && row.teamId !== identity.teamId)) {
      quality.identityMismatches++;
      continue;
    }
    if (row.completed !== true || !isTimestamp(completionBound) || completionBound < row.date ||
        (retrospective && !validRetrospectiveTimes(row))) {
      quality.unverifiedCompletion++;
      continue;
    }
    if (typeof row.played !== 'boolean' || (row.played && row.stats != null &&
        (typeof row.stats !== 'object' || Array.isArray(row.stats)))) {
      quality.invalidRecords++;
      continue;
    }
    if (!row.played) quality.didNotPlay++;
    const event = normalize(row, quality, retrospective);
    const signature = JSON.stringify(event);
    const existing = events.get(event.id);
    if (existing) {
      quality.duplicateRows++;
      if (existing.signature !== signature) conflicts.add(event.id);
      continue;
    }
    events.set(event.id, { event, signature });
  }
  quality.conflictingEvents = conflicts.size;
  return [...events.values()].map(({ event }) => event)
    .filter(event => event.played && !conflicts.has(event.id))
    .sort((a, b) => a.date - b.date || (a.id < b.id ? -1 : Number(a.id > b.id)));
}

function validRetrospectiveTimes({ finalAt, observedAt, availableAt }) {
  return (observedAt === null || (isTimestamp(observedAt) && observedAt >= finalAt)) &&
    (availableAt === null || (isTimestamp(availableAt) && availableAt >= finalAt &&
      (observedAt === null || availableAt <= observedAt)));
}

function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const total = sorted.reduce((sum, value) => sum + value, 0);
  const mean = n ? total / n : null;
  const median = n ? (sorted[Math.floor((n - 1) / 2)] + sorted[Math.floor(n / 2)]) / 2 : null;
  const sampleVariance = n > 1
    ? sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1)
    : null;
  const sampleStandardDeviation = sampleVariance === null ? null : Math.sqrt(sampleVariance);
  return {
    mean, median, sampleVariance, sampleStandardDeviation,
    min: sorted[0] ?? null, max: sorted[n - 1] ?? null,
    coefficientOfVariation: mean > 0 && sampleStandardDeviation !== null
      ? sampleStandardDeviation / mean : null,
    total
  };
}

function rate(rows, market) {
  let totalProduction = 0;
  let totalMatchingMinutes = 0;
  let sampleSize = 0;
  for (const row of rows) {
    if (row.minutes === null || row.stats[market] === null) continue;
    totalProduction += row.stats[market];
    totalMatchingMinutes += row.minutes;
    sampleSize++;
  }
  const perMinute = sampleSize ? totalProduction / totalMatchingMinutes : null;
  return {
    sampleSize, totalMatchingMinutes, totalProduction, perMinute,
    per36Minutes: perMinute === null ? null : perMinute * 36
  };
}

function historicalLine(values, line) {
  if (line === undefined) return null;
  const over = values.filter(value => value > line).length;
  const under = values.filter(value => value < line).length;
  const n = values.length;
  const push = n - over - under;
  return {
    line, over, under, push, validSampleSize: n,
    historicalFrequencies: { over: n ? over / n : null, under: n ? under / n : null, push: n ? push / n : null }
  };
}

function minutesSummary(rows) {
  const values = rows.map(row => row.minutes).filter(value => value !== null);
  const { total, ...summary } = summarize(values);
  return { validSampleSize: values.length, totalValidMinutes: total, ...summary };
}

function windowFeatures(rows, requestedSampleSize, lines) {
  const appearanceCount = rows.length;
  const appearanceTargetMet = requestedSampleSize === null ? null : appearanceCount === requestedSampleSize;
  const markets = Object.fromEntries(MARKETS.map(market => {
    const values = rows.map(row => row.stats[market]).filter(value => value !== null);
    const { total, ...summary } = summarize(values);
    return [market, {
      validSampleSize: values.length, missingStatistics: appearanceCount - values.length,
      completeness: !values.length ? 'empty'
        : appearanceTargetMet === false || values.length < appearanceCount ? 'partial' : 'complete',
      ...summary, productionRate: rate(rows, market), lineAnalysis: historicalLine(values, lines[market])
    }];
  }));
  return {
    requestedSampleSize, appearanceCount, appearanceTargetMet,
    eventIds: rows.map(row => row.id), minutes: minutesSummary(rows), markets
  };
}

function contextGroups(rows, field, lines) {
  const groups = new Map();
  for (const row of rows) {
    const key = row[field];
    if (key === null) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return Object.fromEntries([...groups.keys()].sort().map(key => [
    key, windowFeatures(groups.get(key), null, lines)
  ]));
}

function comparison(recent, baseline, valueKey) {
  const recentValue = recent[valueKey];
  const baselineValue = baseline[valueKey];
  return {
    recentSampleSize: recent.validSampleSize ?? recent.sampleSize,
    baselineSampleSize: baseline.validSampleSize ?? baseline.sampleSize,
    recentValue, baselineValue,
    delta: recentValue === null || baselineValue === null ? null : recentValue - baselineValue
  };
}

export function buildPlayerStatisticalFeatures(options) {
  return buildFeatures(options, false);
}

// Accept only normalized retrospective entries from the historical evidence adapter.
export function buildRetrospectivePlayerStatisticalFeatures({ retrospectiveOnly, ...options }) {
  if (!Array.isArray(retrospectiveOnly)) throw new TypeError('Expected normalized retrospective evidence.');
  const appearances = retrospectiveOnly.map(entry => entry?.classification === 'retrospective_only'
    ? { ...entry.record, finalAt: entry.finalAt, observedAt: entry.observedAt ?? null, availableAt: entry.availableAt ?? null }
    : null);
  return buildFeatures({ ...options, appearances }, true);
}

function buildFeatures({ appearances, cutoff, athleteId, teamId = null, season, lines = {} }, retrospective) {
  if (!Array.isArray(appearances) || !isTimestamp(cutoff) || !isId(athleteId) ||
      (teamId !== null && !isId(teamId)) || !isSeason(season)) {
    throw new TypeError('Expected appearances, cutoff in UTC milliseconds, athlete ID and season ending year.');
  }
  if (!lines || typeof lines !== 'object' || Array.isArray(lines) ||
      Object.entries(lines).some(([market, line]) => !MARKETS.includes(market) ||
        typeof line !== 'number' || !Number.isSafeInteger(line * 2) || line < 0)) {
    throw new TypeError('Lines must use supported market keys and nonnegative integer or half-point numbers.');
  }
  const suppliedLines = Object.fromEntries(Object.entries(lines));
  const identity = { athleteId, teamId };
  const quality = {
    suppliedRows: appearances.length, atOrAfterCutoff: 0, invalidRecords: 0,
    identityMismatches: 0, unverifiedCompletion: 0, didNotPlay: 0,
    duplicateRows: 0, conflictingEvents: 0, invalidStatisticValues: 0, invalidMinutesValues: 0
  };
  const accepted = collect(appearances, cutoff, identity, quality, retrospective);
  const seasonRows = accepted.filter(row => row.season === season);
  const fields = ['season', 'teamId', 'venue', 'opponentId', 'minutes'];
  const missing = Object.fromEntries(fields.map(field => [
    field, accepted.filter(row => row[field] === null).length
  ]));
  const latest = accepted.slice(-5);
  const baseline = accepted.slice(-20, -5);
  const windows = {
    last5: windowFeatures(latest, 5, suppliedLines),
    last10: windowFeatures(accepted.slice(-10), 10, suppliedLines),
    last20: windowFeatures(accepted.slice(-20), 20, suppliedLines),
    seasonToDate: windowFeatures(seasonRows, null, suppliedLines)
  };
  const dataQuality = {
    ...quality, acceptedAppearances: accepted.length, missing,
    outOfSeasonAppearances: accepted.length - missing.season - seasonRows.length,
    shortfalls: { last5: Math.max(0, 5 - accepted.length), last10: Math.max(0, 10 - accepted.length),
      last20: Math.max(0, 20 - accepted.length) },
    missingStatistics: Object.fromEntries(MARKETS.map(market => [
      market, accepted.filter(row => row.stats[market] === null).length
    ]))
  };
  return {
    schemaVersion: 1, cutoff, identity, season, seasonHistoryCoverage: 'available_only',
    ...(retrospective ? { evidenceMode: 'retrospective_chronological', pointInTimeVerified: false } : {}),
    appearances: accepted.map(({ stats, played, ...metadata }) => metadata),
    windows,
    trends: {
      recentAppearances: latest.length, baselineAppearances: baseline.length,
      minutes: comparison(windows.last5.minutes, minutesSummary(baseline), 'mean'),
      productionPer36: Object.fromEntries(MARKETS.map(market => [
        market, comparison(windows.last5.markets[market].productionRate, rate(baseline, market), 'per36Minutes')
      ]))
    },
    context: {
      scope: 'seasonToDate',
      venueMissing: seasonRows.filter(row => row.venue === null).length,
      opponentMissing: seasonRows.filter(row => row.opponentId === null).length,
      byVenue: contextGroups(seasonRows, 'venue', suppliedLines),
      byOpponent: contextGroups(seasonRows, 'opponentId', suppliedLines)
    },
    dataQuality
  };
}
