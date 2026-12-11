import test from 'node:test';
import assert from 'node:assert/strict';
import { shadowHighlights, disagreementTable, resultSummary, SHADOWS } from '../odds/shadow-boards.mjs';

// Synthetic lines only.
const line = (o = {}) => ({ playerId: 1, fixtureId: 'F', market: 'PTS', line: 20.5, over: 1.9, under: 1.9,
  modelPOver: 0.5, side: 'over', highlight: false, roleChange: false, injuryStatus: null, ...o });
const D = SHADOWS.find(s => s.id === 'D');

test('shadow D lowers the model P(over) by 3 points before the 50/50 mix', () => {
  // Fair price 50/50 at 1.90/1.90. Model 0.62 -> 0.59 -> mix 0.545 -> over value 0.0355 >= 3%.
  const [h] = shadowHighlights([line({ modelPOver: 0.62 })], D);
  assert.equal(h.side, 'over');
  assert.ok(Math.abs(h.pOver - 0.545) < 1e-9);
  // Model 0.60 -> 0.57 -> 0.535 -> value 0.0165: below the bar.
  assert.equal(shadowHighlights([line({ modelPOver: 0.60 })], D).length, 0);
  // Under side gains from the shift: model 0.40 -> 0.37 -> mix 0.435 -> under value 0.0735.
  assert.equal(shadowHighlights([line({ modelPOver: 0.40 })], D)[0].side, 'under');
});

test('one highlight per player, game and market; role changes and uncertain status skipped', () => {
  const lines = [line({ line: 19.5, modelPOver: 0.70 }), line({ line: 20.5, modelPOver: 0.75 }),
    line({ playerId: 2, modelPOver: 0.9, roleChange: true }), line({ playerId: 3, modelPOver: 0.9, injuryStatus: 'questionable' })];
  const out = shadowHighlights(lines, D);
  assert.equal(out.length, 1);
  assert.equal(out[0].line, 20.5);
  assert.equal(out[0].shadow, 'D');
});

test('the official side and highlight are kept for comparison', () => {
  const [h] = shadowHighlights([line({ modelPOver: 0.40, side: 'under', highlight: true })], D);
  assert.equal(h.officialSide, 'under');
  assert.equal(h.officialHighlight, true);
  assert.equal(resultSummary([{ ...h, result: 'win', profit: 0.9 }]).alsoOfficial, 1);
});

test('disagreement table bands the model-minus-Betano gap on the board side', () => {
  const rows = disagreementTable([
    line({ modelPOver: 0.55, result: 'win', profit: 0.9 }),      // gap +5 pts
    line({ modelPOver: 0.75, result: 'loss', profit: -1 }),      // gap +25 pts
    line({ modelPOver: 0.25, side: 'under', result: 'loss', profit: -1 }), // under: gap +25 pts
    line({ modelPOver: 0.7, result: 'void', profit: 0 })         // not settled: ignored
  ]);
  assert.deepEqual(rows.map(r => [r.band, r.lines]), [['0–10 pts', 1], ['20–30 pts', 2]]);
  assert.equal(rows[1].happened, 0);
  assert.ok(Math.abs(rows[1].model - 0.75) < 1e-9);
});
