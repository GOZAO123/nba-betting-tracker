import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closingOdds } from '../hockey/prices.mjs';
import { gameLines, trackingOf } from '../hockey/lines.mjs';

const T = (iso, price, active = true) => ({ createdAt: iso, price, active });
const hist = (ticks1, ticksX = [T('2026-12-19T17:00:00Z', 4.0)], ticks2 = [T('2026-12-19T17:00:00Z', 3.0)]) => ({
  markets: { 153: { outcomes: { 153: { players: { 0: ticks1 } }, 154: { players: { 0: ticksX } }, 155: { players: { 0: ticks2 } } } },
    1526: { outcomes: { 1526: { players: { 0: [T('2026-12-19T17:30:00Z', 1.9)] } }, 1527: { players: { 0: [T('2026-12-19T17:30:00Z', 1.9)] } } } } },
});
const start = Date.parse('2026-12-19T18:00:00Z');

test('closing price: last active price before face-off; in-play and suspended prices ignored', () => {
  const c = closingOdds(hist([T('2026-12-19T12:00:00Z', 2.5), T('2026-12-19T17:50:00Z', 2.2), T('2026-12-19T17:55:00Z', 2.1, false), T('2026-12-19T18:20:00Z', 1.4)]), start);
  assert.equal(c.p1, 2.2);
  assert.deepEqual([c.px, c.p2, c.o55, c.u55], [4.0, 3.0, 1.9, 1.9]);
  assert.equal(closingOdds(hist([T('2026-12-19T18:05:00Z', 1.5)]), start).p1, undefined, 'only in-play prices: no closing price');
  assert.equal(closingOdds(null, start), null);
});

test('lines: closing price and margin-free closing chance carried to the highlight history', () => {
  const f = { id: 'g1', slateDay: '2026-12-19', league: 'Liiga', start: '2026-12-19T18:00:00.000Z', home: 'A', away: 'B',
    regulation: { home: 0.55, draw: 0.2, away: 0.25 }, over: { 4.5: 0.6, 5.5: 0.45, 6.5: 0.3 }, baseline: { regulation: { home: 0.45, draw: 0.21, away: 0.34 } } };
  const price = { takenAt: '2026-12-19T12:00:00Z', odds: { p1: 2.1, px: 4.2, p2: 3.3 }, close: { p1: 2.0, px: 4.0, p2: 3.6, o55: 1.9, u55: 1.9 } };
  const game = { id: 'g1', status: 'final', homeGoals: 3, awayGoals: 1, decidedIn: 'REG' };
  const { lines } = gameLines(f, price, game);
  const one = lines.find((l) => l.mk === '1X2' && l.sel === '1');
  assert.equal(one.hl, 1);
  assert.equal(one.c, 2.0);
  const q = (1 / 2.0) / (1 / 2.0 + 1 / 4.0 + 1 / 3.6);
  assert.equal(one.cq, Math.round(q * 1000) / 1000);
  assert.equal(lines.find((l) => l.mk === 'TOT' && l.sel === 'O' && l.ln === 5.5).cq, 0.5);
  const { history } = trackingOf([f], new Map([['g1', game]]), { g1: price });
  assert.equal(history[0].c, 2.0);
  assert.deepEqual([history[0].sc, history[0].fx], [[3, 1], undefined], 'the 60-minute score rides along (owner, 22 Dec)');
  assert.ok(history[0].o * history[0].cq - 1 > 0, 'took 2.10 when the market closed at a fair ~2.11 or shorter');
  const none = gameLines(f, { ...price, close: undefined }, game).lines.find((l) => l.sel === '1');
  assert.equal(none.c, undefined);
});

test('benchmarks: Betano favourite = lowest 1X2 price, model favourite = highest chance; settled games only', () => {
  const f = { id: 'g1', slateDay: '2026-12-19', league: 'Liiga', start: '2026-12-19T18:00:00.000Z', home: 'A', away: 'B',
    regulation: { home: 0.3, draw: 0.22, away: 0.48 }, over: { 4.5: 0.6, 5.5: 0.45, 6.5: 0.3 }, baseline: { regulation: { home: 0.45, draw: 0.21, away: 0.34 } } };
  const price = { takenAt: '2026-12-19T12:00:00Z', odds: { p1: 2.0, px: 4.0, p2: 3.1 } };
  const draw = { id: 'g1', status: 'final', homeGoals: 3, awayGoals: 2, decidedIn: 'OT' };
  const { bench } = trackingOf([f], new Map([['g1', draw]]), { g1: price });
  assert.deepEqual(bench[0].slice(0, 8), ['2026-12-19', 'Liiga', 0, 2.0, 0, 2, 3.1, 0], 'draw after 60 minutes: both favourites lose');
  // Best-value pick: away 0.48 × 3.1 − 1 = +48.8% is the best priced line (no totals prices here).
  assert.deepEqual(bench[0].slice(8, 12), [3.1, 0, '2', 0.488]);
  // Two picks per game (owner, 23 Dec): the 1X2 pick is the same line; no totals prices, so no totals pick.
  assert.deepEqual(bench[0].slice(12), [3.1, 0, '2', 0.488, null, null, null, null]);
  const withTot = trackingOf([f], new Map([['g1', draw]]), { g1: { ...price, odds: { ...price.odds, o55: 2.4, u55: 1.6 } } }).bench[0];
  // Over 5.5: 0.45 x 2.4 - 1 = +8%; Under: 0.55 x 1.6 - 1 = -12%. 3-2 after OT = 2-2 after 60 minutes: under wins.
  assert.deepEqual(withTot.slice(16), [2.4, 0, 'O5.5', 0.08]);
  const away = { id: 'g1', status: 'final', homeGoals: 1, awayGoals: 4, decidedIn: 'REG' };
  assert.deepEqual(trackingOf([f], new Map([['g1', away]]), { g1: price }).bench[0].slice(4, 12), [0, 2, 3.1, 1, 3.1, 1, '2', 0.488]);
  assert.deepEqual(trackingOf([f], new Map(), { g1: price }).bench, [], 'not settled: left out');
  assert.deepEqual(trackingOf([f], new Map([['g1', away]]), { g1: { ...price, odds: { p1: 2.0, px: 4.0 } } }).bench, [], 'missing price: left out');
});

test('history rows: 60-minute score, plus the final with OT/SO when the game went on', () => {
  const f = { id: 'g1', slateDay: '2026-12-19', league: 'NHL', start: '2026-12-19T18:00:00.000Z', home: 'A', away: 'B',
    regulation: { home: 0.2, draw: 0.5, away: 0.3 }, over: { 4.5: 0.6, 5.5: 0.45, 6.5: 0.3 }, baseline: { regulation: { home: 0.45, draw: 0.21, away: 0.34 } } };
  const price = { takenAt: '2026-12-19T12:00:00Z', odds: { p1: 2.0, px: 4.0, p2: 3.1 } };
  const ot = { id: 'g1', status: 'final', homeGoals: 4, awayGoals: 3, decidedIn: 'OT' };
  const row = trackingOf([f], new Map([['g1', ot]]), { g1: price }).history.find((h) => h.sel === 'X');
  assert.deepEqual([row.res, row.sc, row.fx], ['win', [3, 3], [4, 3, 'OT']]);
  const live = trackingOf([f], new Map([['g1', { id: 'g1', status: 'live', homeGoals: 1, awayGoals: 0, decidedIn: null }]]), { g1: price }).history[0];
  assert.equal(live.sc, undefined);
});
