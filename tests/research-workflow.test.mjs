import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowForecast, formatDisagreement, reviewWorkflowForecast } from '../research-workflow.mjs';

test('the synthetic two-button fixture computes all eight markets with source labels', () => {
  const forecast = createWorkflowForecast();
  assert.equal(forecast.datasetKind, 'synthetic');
  assert.deepEqual(forecast.rows.map(row => row.market).sort(), ['3PT', 'AST', 'PA', 'PR', 'PRA', 'PTS', 'RA', 'REB']);
  for (const row of forecast.rows) {
    assert.equal(row.line.kind, 'synthetic_research');
    assert.equal(row.history.validSampleSize, 20);
    assert.ok(Number.isFinite(row.pointProjection.projection));
    assert.ok(Number.isFinite(row.history.sampleStandardDeviation));
    assert.ok(Number.isFinite(row.disagreement.over));
    assert.ok(Object.values(row.probabilities).every(model => model.eligible));
  }
});

test('probability disagreement uses percentage points', () => {
  assert.equal(formatDisagreement(0.125), '12.5 pp');
  assert.equal(formatDisagreement(0), '0.0 pp');
  assert.equal(formatDisagreement(null), 'Unavailable');
});

test('completed synthetic review uses original projections and descriptive probability scores', () => {
  const forecast = createWorkflowForecast();
  const original = structuredClone(forecast);
  const review = reviewWorkflowForecast(forecast, 'played');
  assert.equal(review.completedFixtures, 1);
  assert.equal(review.resolvedPlayerObservations, 1);
  assert.equal(review.unresolvedParticipation, 0);
  assert.equal(review.scoredObservations, 1);
  assert.equal(review.timingQualified, 0);
  assert.equal(review.timingUnverifiedScored, 1);
  assert.equal(review.markets.length, 8);
  for (const market of review.markets) {
    const row = forecast.rows.find(row => row.market === market.market);
    assert.equal(market.error, row.pointProjection.projection - market.actual);
    assert.ok(market.scores.every(([, score]) => Number.isFinite(score.brier)));
  }
  const pts = forecast.rows.find(row => row.market === 'PTS').probabilities.P0.probabilities.over;
  const score = review.markets.find(row => row.market === 'PTS').scores.find(([id]) => id === 'P0')[1];
  assert.equal(score.brier, (pts - 1) ** 2);
  assert.equal(score.logLoss, -Math.log(pts));
  assert.deepEqual(forecast, original);
});

test('DNP and unresolved outcomes stay unscored and genuine inputs are rejected', () => {
  const forecast = createWorkflowForecast();
  for (const status of ['dnp', 'unresolved']) {
    const review = reviewWorkflowForecast(forecast, status);
    assert.deepEqual(review.markets, []);
    assert.equal(review.completedFixtures, 1);
    assert.equal(review.resolvedPlayerObservations, Number(status === 'dnp'));
    assert.equal(review.unresolvedParticipation, Number(status === 'unresolved'));
    assert.equal(review.scoredObservations, 0);
    assert.equal(review.timingUnverifiedScored, 0);
  }
  assert.throws(() => reviewWorkflowForecast({ ...forecast, datasetKind: 'genuine' }, 'played'), /Invalid synthetic review/);
});
