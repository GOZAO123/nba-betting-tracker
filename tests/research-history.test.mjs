import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSyntheticHistory, syntheticHistory } from '../research-history.mjs';

const near = (value, expected) => assert.ok(Math.abs(value - expected) < 1e-12);

test('descriptive projection scores match the frozen PTS example', () => {
  const { point, pointSamples } = evaluateSyntheticHistory(syntheticHistory(), 'PTS');
  const { M0, M1, M3 } = point.models;
  assert.deepEqual([M0.pairedCount, M0.mae, M0.rmse, M0.meanSignedError], [2, 2, 2, 0]);
  assert.deepEqual([M1.pairedCount, M1.mae, M1.rmse, M1.meanSignedError], [1, 1, 1, -1]);
  assert.deepEqual([M3.pairedCount, M3.mae, M3.meanSignedError], [2, 0.5, 0.5]);
  near(M3.rmse, Math.sqrt(0.5));
  assert.deepEqual(pointSamples.find(pair => pair.left === 'M0' && pair.right === 'M3'),
    { left: 'M0', right: 'M3', shared: 2, matched: true, available: true });
  assert.equal(pointSamples.find(pair => pair.right === 'M1').matched, false);
});

test('half-point and push scoring remain in their existing separate strata', () => {
  const { probability } = evaluateSyntheticHistory(syntheticHistory(), 'PTS');
  const binary = probability.half_point.metrics.models;
  const integer = probability.integer.metrics.models;
  near(binary.P0.scores.brier, 0.16);
  near(binary.P0.scores.exactLogLoss.mean, -Math.log(0.6));
  near(integer.P0.scores.brier, 0.98);
  near(integer.P0.scores.exactLogLoss.mean, -Math.log(0.2));
  assert.equal(binary.P2.scores.brier, null);
  const pushBin = integer.P0.reliability.push.find(bin => bin.count);
  assert.deepEqual([pushBin.count, pushBin.averageProbability, pushBin.observedFrequency, pushBin.interpretable], [1, 0.2, 1, false]);
  assert.ok(probability.half_point.samples.find(compare => compare.right === 'P1').matched);
  const reb = evaluateSyntheticHistory(syntheticHistory(), 'REB').probability.half_point;
  assert.deepEqual(reb.samples[0], { left: 'P0', right: 'P1', shared: 1, matched: false, available: true });
});

test('DNP and pending are excluded and correlated markets count once per player-game', () => {
  const records = syntheticHistory();
  records[2].markets.PTS.actual = 100;
  records[3].markets.PTS.actual = 200;
  for (const market of Object.keys(records[0].markets)) {
    const evaluation = evaluateSyntheticHistory([...records, structuredClone(records[0])], market);
    assert.deepEqual(evaluation.counts, { preserved: 4, pending: 1, completed: 3, played: 2, scored: 2, dnp: 1,
      other: 0, qualified: 0, unverified: 2, unique: 4 });
    assert.equal(evaluation.point.models.M0.pairedCount, 2);
  }
  const conflict = structuredClone(records[0]);
  conflict.markets.PTS.actual++;
  assert.throws(() => evaluateSyntheticHistory([...records, conflict], 'PTS'), /Conflicting duplicate/);
});

test('genuine, historical, prospective and malformed inputs cannot enter synthetic scores', () => {
  const [record] = syntheticHistory();
  for (const override of [{ datasetKind: 'genuine' }, { datasetKind: 'historical' },
    { evidenceMode: 'retrospective_chronological' }, { evidenceMode: 'prospective' }, { timing: 'qualified' }]) {
    assert.throws(() => evaluateSyntheticHistory([{ ...record, ...override }], 'PTS'), /Unsupported evidence population/);
  }
  assert.throws(() => evaluateSyntheticHistory(null, 'PTS'), /Invalid synthetic evaluation input/);
  const bad = structuredClone(record);
  delete bad.markets.PTS.projections.M0;
  assert.throws(() => evaluateSyntheticHistory([bad], 'PTS'), /Invalid model projection/);
});

test('combined markets derive actuals and additive projections while keeping missing values', () => {
  const records = syntheticHistory();
  const components = { PR: ['PTS', 'REB'], PA: ['PTS', 'AST'], RA: ['REB', 'AST'], PRA: ['PTS', 'REB', 'AST'] };
  const expected = {
    PR: [3.5, Math.sqrt(12.5), 0.5, -1, 1, Math.sqrt(2)],
    PA: [3.5, Math.sqrt(12.5), 0.5, -1, 1, Math.sqrt(2)],
    RA: [3, Math.sqrt(10), 1, 0, 1, Math.sqrt(2)],
    PRA: [5, Math.sqrt(26), 1, -1, 1.5, Math.sqrt(4.5)]
  };
  for (const [market, parts] of Object.entries(components)) {
    for (const { markets } of records) {
      const row = markets[market];
      const actuals = parts.map(id => markets[id].actual);
      assert.equal(row.actual, actuals.includes(null) ? null : actuals.reduce((sum, value) => sum + value, 0));
      for (const id of ['M0', 'M1', 'M3']) {
        const projections = parts.map(part => markets[part].projections[id]);
        assert.equal(row.projections[id], projections.includes(null) ? null : projections.reduce((sum, value) => sum + value, 0));
      }
    }
    const { point, probability } = evaluateSyntheticHistory(records, market);
    const { M0, M1, M3 } = point.models;
    assert.deepEqual([M0.pairedCount, M1.pairedCount, M3.pairedCount], [2, 1, 2]);
    const values = [M0.mae, M0.rmse, M0.meanSignedError, M1.meanSignedError, M3.mae, M3.rmse];
    values.forEach((value, i) => near(value, expected[market][i]));
    near(probability.half_point.metrics.models.P0.scores.brier, 0.16);
    near(probability.integer.metrics.models.P0.scores.brier, 0.98);
  }
});
