const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const CONFIG = Object.freeze({
  recentAppearances: 5,
  precedingMaxAppearances: 15,
  recentMinutesWeight: 0.35,
  recentRateWeight: 0.25,
  minRecentSamples: 3,
  minPrecedingSamples: 8,
  minWindowCoverage: 0.6,
  minMinutes: 1,
  maxMinutes: 48,
  minBaselineMultiplier: 0.8,
  maxBaselineMultiplier: 1.2
});

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const covered = (count, appearances, minimum) =>
  count >= minimum && count >= Math.ceil(appearances * CONFIG.minWindowCoverage);
const sample = (value, count) => ({ value, sampleSize: count });
const blend = (recent, preceding, weight) => preceding + weight * (recent - preceding);

function assessCoverage(signal, trends, kind) {
  const reasons = [];
  if (!covered(signal.recentSampleSize, trends.recentAppearances, CONFIG.minRecentSamples) ||
      !Number.isFinite(signal.recentValue)) reasons.push('insufficient_recent_' + kind);
  if (!covered(signal.baselineSampleSize, trends.baselineAppearances, CONFIG.minPrecedingSamples) ||
      !Number.isFinite(signal.baselineValue)) reasons.push('insufficient_preceding_' + kind);
  return reasons;
}

export function projectPlayerMarkets(profile) {
  if (profile?.schemaVersion !== 1 || !profile.windows?.last20?.markets || !profile.trends?.minutes ||
      !MARKETS.every(market => profile.windows.last20.markets[market] && profile.trends.productionPer36?.[market])) {
    throw new TypeError('Expected a version 1 profile from buildPlayerStatisticalFeatures.');
  }
  const { trends } = profile;
  const minutes = trends.minutes;
  const minutesReasons = assessCoverage(minutes, trends, 'minutes');
  let expectedMinutes = null;
  if (!minutesReasons.length) {
    const blended = blend(minutes.recentValue, minutes.baselineValue, CONFIG.recentMinutesWeight);
    const bounded = clamp(blended,
      CONFIG.minBaselineMultiplier * minutes.baselineValue, CONFIG.maxBaselineMultiplier * minutes.baselineValue);
    expectedMinutes = clamp(bounded, CONFIG.minMinutes, CONFIG.maxMinutes);
  }

  const markets = Object.fromEntries(MARKETS.map(market => {
    const history = profile.windows.last20.markets[market];
    const rate = trends.productionPer36[market];
    const rateReasons = assessCoverage(rate, trends, 'matched_rate');
    const expectedProductionPerMinute = rateReasons.length ? null
      : blend(rate.recentValue, rate.baselineValue, CONFIG.recentRateWeight) / 36;
    const eligible = expectedMinutes !== null && expectedProductionPerMinute !== null;
    return [market, {
      eligible,
      reasons: [...minutesReasons, ...rateReasons],
      longerTermBaseline: {
        window: 'last20', sampleSize: history.validSampleSize, mean: history.mean,
        sampleVariance: history.sampleVariance, sampleStandardDeviation: history.sampleStandardDeviation
      },
      recentProductionPerMinute: sample(rate.recentValue === null ? null : rate.recentValue / 36, rate.recentSampleSize),
      precedingProductionPerMinute: sample(rate.baselineValue === null ? null : rate.baselineValue / 36, rate.baselineSampleSize),
      expectedProductionPerMinute,
      projection: eligible ? expectedMinutes * expectedProductionPerMinute : null
    }];
  }));

  return {
    schemaVersion: 1,
    modelVersion: 'minutes-rate-v1',
    ...(profile.evidenceMode === 'retrospective_chronological'
      ? { evidenceMode: profile.evidenceMode, pointInTimeVerified: false } : {}),
    configuration: { ...CONFIG },
    cutoff: profile.cutoff,
    identity: { ...profile.identity },
    season: profile.season,
    featureCoverage: {
      featureSchemaVersion: profile.schemaVersion,
      seasonHistoryCoverage: profile.seasonHistoryCoverage,
      recentEventIds: [...profile.windows.last5.eventIds],
      precedingEventIds: profile.windows.last20.eventIds.slice(0, trends.baselineAppearances),
      dataQuality: structuredClone(profile.dataQuality)
    },
    minutes: {
      recent: sample(minutes.recentValue, minutes.recentSampleSize),
      preceding: sample(minutes.baselineValue, minutes.baselineSampleSize),
      expectedMinutes,
      reasons: minutesReasons
    },
    markets
  };
}
