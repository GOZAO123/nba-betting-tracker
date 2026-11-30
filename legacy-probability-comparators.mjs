import { marketTrainingRows, minutesAwareAdjustedMean } from './chronological-evaluation.mjs';

export const LEGACY_VERSION = Object.freeze({
  B0: 'btNextForecast-original-line-v1',
  B1: 'btMinutesAwareForecast-original-line-v1',
  R0: 'uninformed-binary-v1'
});
const clip = value => Math.min(0.98, Math.max(0.02, value));

// Exact arithmetic from btNormalCdf in the published index.html.
function normalCdf(x) {
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t +
    0.254829592) * t * Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

export function legacyProbabilityForecasts(appearances, market, line, lineReason) {
  const binary = over => ({ over, under: 1 - over, push: 0 });
  const result = (probabilities, reasons, trainingEventIds = []) => ({ probabilities, reasons, trainingEventIds });
  const abstain = (reason, ids) => result(null, [reason], ids);
  const incompatible = lineReason ?? (Number.isInteger(line?.value) ? 'binary_model_requires_half_point' : null);
  if (incompatible) return Object.fromEntries(['B0', 'B1', 'R0'].map(model => [model, abstain(incompatible)]));

  const R0 = result(binary(0.5), []);
  const rows = marketTrainingRows(appearances, market);
  const ids = rows.map(row => row.id);
  const withoutLegacy = reason => ({ B0: abstain(reason, ids), B1: abstain(reason, ids), R0 });
  if (line.kind !== 'synthetic_research') return withoutLegacy('original_model_requires_synthetic_line');
  if (rows.length !== 12) return withoutLegacy('insufficient_valid_market_values');
  const values = rows.map(row => row.value);
  const sorted = [...values].sort((a, b) => a - b);
  const originalLine = Math.floor((sorted[5] + sorted[6]) / 2) + 0.5;
  if (line.value !== originalLine) return withoutLegacy('line_differs_from_original_training_line');
  const mean = values.reduce((sum, value) => sum + value, 0) / 12;
  const sd = Math.max(1, Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / 11));
  const over = location => 1 - normalCdf((originalLine - location) / sd);
  const hits = values.filter(value => value > originalLine).length;
  const initial = clip(0.55 * over(mean) + 0.45 * ((hits + 2) / 16));
  const adjusted = minutesAwareAdjustedMean(rows);
  const challenger = adjusted.value === null ? null : clip(initial + 0.35 * (over(adjusted.value) - over(mean)));
  return {
    B0: result(binary(initial), [], ids),
    B1: Number.isFinite(challenger) ? result(binary(challenger), [], ids)
      : result(null, adjusted.reasons.length ? adjusted.reasons : ['legacy_numerical_failure'], ids),
    R0
  };
}
