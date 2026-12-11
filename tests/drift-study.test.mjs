import test from 'node:test';
import assert from 'node:assert/strict';
import { learnLevels, adjusted } from '../history/drift-study.mjs';

// Synthetic items only.
const item = (o = {}) => ({ market: 'PTS', offset: 0, forecast: 20, actual: 18, line: 20.5, p: 0.45, ...o });

test('levels need enough earlier player-games, from centre-line rows only', () => {
  assert.equal(learnLevels(Array.from({ length: 50 }, () => item())).PTS.k, 1);
  const many = [...Array.from({ length: 300 }, () => item()), ...Array.from({ length: 300 }, () => item({ offset: 1, actual: 40 }))];
  assert.ok(Math.abs(learnLevels(many).PTS.k - 0.9) < 1e-9);
});

test('D lowers P(over) by 3 points; none keeps it', () => {
  assert.equal(adjusted(item(), 'none', {}), 0.45);
  assert.ok(Math.abs(adjusted(item(), 'D', {}) - 0.42) < 1e-9);
});

test('level scales the forecast before reading the empirical distribution', () => {
  const empirical = { PTS: [{ upper: Infinity, ratios: [0.5, 0.8, 0.9, 1.0, 1.1, 1.2, 1.5] }] };
  const levels = { PTS: { k: 0.9 } };
  const plain = adjusted(item(), 'level', { levels: { PTS: { k: 1 } }, empirical });
  const lower = adjusted(item(), 'level', { levels, empirical });
  const half = adjusted(item(), 'level-half', { levels, empirical });
  assert.ok(lower < plain && half <= plain && half >= lower);
});
