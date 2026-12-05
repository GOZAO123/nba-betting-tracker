import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkflowForecast, formatDisagreement, reviewWorkflowForecast, reviewOverview, validateRetainedSnapshot } from '../research-workflow.mjs';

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

test('missing statistics and identity mismatches keep synthetic reviews unscored', () => {
  for (const scenario of ['unavailable', 'identity']) {
    const review = reviewWorkflowForecast(createWorkflowForecast(), scenario);
    assert.equal(review.scoredObservations, 0);
    assert.equal(review.resolvedPlayerObservations, 0);
    assert.deepEqual(review.markets, []);
  }
});

test('retained snapshot validation requires a pending genuine record with eight unique markets', () => {
  const snapshot = {
    datasetKind: 'genuine', mode: 'retained-snapshot', status: 'pending', completionEvidence: 'unavailable',
    snapshot: 'snapshot-' + 'a'.repeat(32), forecastSha256: 'b'.repeat(64), playerLabel: 'Test fixture',
    generatedAt: 1, startAt: 2, fixture: { home: 'Test Home', away: 'Test Away', evidenceSha256: 'c'.repeat(64) },
    markets: createWorkflowForecast().rows.map(({ market }) => ({
      market, line: null, projections: { M0: null, M1: null, M3: null },
      probabilities: { P0: null, P1: null, P2: null }
    }))
  };
  assert.equal(validateRetainedSnapshot(snapshot), snapshot);
  for (const change of [
    { datasetKind: 'synthetic' },
    { status: 'completed' },
    { generatedAt: 2 },
    { fixture: { home: '', away: 'Test Away', evidenceSha256: 'c'.repeat(64) } },
    { markets: Array(8).fill(snapshot.markets[0]) },
    { markets: snapshot.markets.map(row => ({ ...row, probabilities: { ...row.probabilities,
      P0: { over: 0.9, under: 0.9, push: 0 }
    } })) }
  ]) assert.throws(() => validateRetainedSnapshot({ ...snapshot, ...change }), /Invalid retained/);
});

test('synthetic execution is separate from simulated pregame chronology', () => {
  const before = Date.now();
  const forecast = createWorkflowForecast();
  assert.ok(forecast.executedAt >= before && forecast.executedAt <= Date.now());
  assert.equal(Object.hasOwn(forecast, 'generatedAt'), false);
  assert.ok(forecast.rows.every(row => row.target.cutoff < row.target.startAt));
  assert.equal(reviewWorkflowForecast(forecast, 'played').timingQualified, 0);
});

test('mock counts are limited to unique valid records returned by review', () => {
  const played = { forecastId: 'played', status: 'played', persisted: true };
  const data = { datasetKind: 'synthetic', items: [
    played, played, { forecastId: 'dnp', status: 'dnp', persisted: true },
    { forecastId: 'missing', status: 'unavailable', persisted: false },
    { forecastId: 'invalid', status: 'invalid_forecast', persisted: false }
  ], pending: { dueRemaining: true }, newlyReconciled: 100 };
  assert.deepEqual(reviewOverview(data), { preserved: 3, pending: 1, completed: 2,
    scope: 'Forecasts in this review response' });
});

test('retained emulator counts use only bounded outcome fingerprints', () => {
  const data = { datasetKind: 'genuine', mode: 'retained-replay', pending: { waiting: true },
    outcomeFingerprints: ['a'.repeat(64), 'a'.repeat(64)] };
  assert.deepEqual(reviewOverview(data), { completed: 1, scope: 'Bounded retained replay review' });
  assert.equal(reviewOverview({ ...data, outcomeFingerprints: undefined }).completed, undefined);
});
