import test from 'node:test';
import assert from 'node:assert/strict';
import { summarise } from '../history/calibration-study.mjs';

// Synthetic data only: a perfectly calibrated set and an overconfident one.
const make = (p, hits, n, extra = {}) => Array.from({ length: n }, (_, i) => ({
  gameId: 'G' + i, playerId: 1, date: '2026-11-01', market: 'PTS', offset: 1, roleChange: false,
  p, over: i < hits ? 1 : 0, ...extra
}));

test('calibrated: favoured-side predicted and happened agree', () => {
  const s = summarise([...make(0.7, 70, 100), ...make(0.3, 30, 100)]);
  assert.equal(s.n, 200);
  const band = s.bands.find(b => b.band === '70–75%');
  assert.ok(Math.abs(band.predicted - 0.7) < 1e-9);
  assert.ok(Math.abs(band.observed - 0.7) < 1e-9);
  assert.ok(Math.abs(s.confident.observed - 0.7) < 1e-9);
  assert.equal(s.bySide.over.n, 100);
  assert.equal(s.bySide.under.n, 100);
});

test('overconfident: the gap shows up as negative', () => {
  const s = summarise(make(0.8, 55, 100));
  assert.ok(s.confident.observed - s.confident.predicted < -0.2);
  assert.ok(s.brier > 0.2);
});

test('empty input', () => assert.deepEqual(summarise([]), { n: 0 }));
