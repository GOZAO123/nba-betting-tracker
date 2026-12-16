import test from 'node:test';
import assert from 'node:assert/strict';
import { q1, q3, bookmakerSplit, formatBookmakerSplit } from '../odds/bookmaker-split.mjs';

// Synthetic lines only.
const line = (o = {}) => ({ day: '2026-12-14', playerId: 1, fixtureId: 'F', market: 'PTS', line: 20.5, over: 1.9, under: 1.9,
  modelPOver: 0.75, side: 'over', result: 'win', highlight: false, ...o });

test('Q1 uses only settled lines 10+ points away from the bookmaker, with a cut-off halfway', () => {
  const r = q1([line(), line({ playerId: 2, result: 'loss' }), line({ playerId: 3, modelPOver: 0.55 }), line({ playerId: 4, result: 'void' })]);
  assert.equal(r.lines, 2);
  assert.ok(Math.abs(r.M - 0.75) < 1e-9 && Math.abs(r.B - 0.5) < 1e-9 && Math.abs(r.cutOff - 0.625) < 1e-9);
  assert.equal(r.H.mean, 0.5);
  assert.equal(q1([]).lines, 0);
});

test('Q3 counts players with 3+ settled closing highlights whose lines all went the same way', () => {
  const s = q3([line(), line({ market: 'REB' }), line({ market: 'AST' }),
    line({ playerId: 2 }), line({ playerId: 2, market: 'REB', result: 'loss' }), line({ playerId: 2, market: 'AST' }),
    line({ playerId: 3 }), line({ playerId: 3, market: 'REB' })]);
  assert.deepEqual([s.stacks, s.allSameWay], [2, 1]);
});

test('split: review window only, pooled first, then each period by the board\'s own bookmaker or by date', () => {
  const settled = [line({ day: '2026-12-10' }), line({ day: '2026-12-14' }), line({ day: '2026-12-17' }), line({ day: '2026-12-24' }),
    line({ day: '2026-12-18', closingOnly: true })];
  const split = bookmakerSplit(settled, { '2026-12-17': 'betano.pt', '2026-12-18': 'bwin.pt' });
  assert.deepEqual(split.rows.map(r => [r.id, r.days]), [
    ['pooled', ['2026-12-14', '2026-12-17', '2026-12-18']], ['betano-2', ['2026-12-17']], ['bwin', ['2026-12-14', '2026-12-18']]]);
  const text = formatBookmakerSplit(split);
  assert.match(text, /Pooled \(decides\)/);
  assert.match(text, /info only/);
});
