import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotsBySlate, settleLine, summarise, formatReport } from '../odds/track-results.mjs';

const name = stamp => `odds-by-tournaments-132-betano.pt-${stamp}.json`;

test('decision and closing snapshots per slate day', () => {
  const days = snapshotsBySlate([name('2026-12-09T11-00-05Z'), name('2026-12-09T23-20-01Z'), name('2026-12-10T02-00-00Z'),
    name('2026-12-10T08-00-00Z'), 'markets-catalogue-x.json']);
  assert.deepEqual(days.map(d => [d.day, d.decision?.takenAt ?? null, d.closing?.takenAt ?? null]), [
    ['2026-12-09', '2026-12-09T11:00:05Z', '2026-12-10T02:00:00Z'],
    ['2026-12-10', null, null]                                  // 08:00 is before the 10:00 decision time
  ]);
  const one = snapshotsBySlate([name('2026-12-09T11-00-05Z')]);
  assert.equal(one[0].closing, null);
});

// SYNTHETIC box scores: a fake store answering the two queries settleLine makes.
function fakeStore(rows) {
  return { db: { prepare: sql => ({ get: (id, date) => sql.includes('pg.team_id')
    ? rows.find(r => r.team_id === id && r.date === date) && { 1: 1 }
    : rows.find(r => r.player_id === id && r.date === date) }) } };
}
const base = { key: 'f|p|PTS|20.5', fixtureId: 'f', playerId: 1, teamId: 10, gameDate: '2026-12-09',
  market: 'PTS', line: 20.5, over: 1.8, under: 2.0, side: 'under', pOver: 0.4, value: 0.2, highlight: true };

test('closing line value, wins, losses, voids and pending games', () => {
  const store = fakeStore([{ team_id: 10, player_id: 1, date: '2026-12-09', minutes: 30, pts: 18, reb: 5, ast: 3, fg3m: 2 },
    { team_id: 10, player_id: 2, date: '2026-12-09', minutes: 0, pts: 0, reb: 0, ast: 0, fg3m: 0 }]);
  const closing = new Map([['f|p|PTS|20.5', { over: 2.1, under: 1.7 }]]);
  const s = settleLine(store, base, closing);
  const fairUnder = 1 - (1 / 2.1) / (1 / 2.1 + 1 / 1.7);
  assert.ok(Math.abs(s.clv - (2.0 * fairUnder - 1)) < 1e-12);
  assert.ok(s.clv > 0);                       // the under shortened: we beat the close
  assert.ok(Math.abs(s.priceMove - (2.0 / 1.7 - 1)) < 1e-12);
  assert.deepEqual([s.result, s.actual, s.profit], ['win', 18, 1]);
  assert.equal(settleLine(store, { ...base, side: 'over' }, closing).result, 'loss');
  assert.equal(settleLine(store, { ...base, market: 'PRA' }, null).actual, 26);
  // On court for seconds (0 minutes after rounding): the bet stands, as on Betano.pt.
  assert.deepEqual([settleLine(store, { ...base, playerId: 2 }, null).result, settleLine(store, { ...base, playerId: 2 }, null).actual], ['win', 0]);
  assert.equal(settleLine(store, { ...base, playerId: 2, side: 'over' }, null).result, 'loss');
  assert.equal(settleLine(store, { ...base, playerId: 3 }, null).result, 'void');     // didn't play: no row, team played
  assert.equal(settleLine(store, { ...base, gameDate: '2026-12-10' }, null).result, 'pending');
  assert.equal(settleLine(store, base, null).clv, null);
});

test('summary groups, win rate vs expectation, and an honest report', () => {
  const lines = [
    { ...base, result: 'win', profit: 1, clv: 0.05 },
    { ...base, playerId: 2, highlight: false, value: -0.1, side: 'over', result: 'loss', profit: -1, clv: -0.02 },
    { ...base, playerId: 3, highlight: false, value: 0.01, result: 'pending', profit: null, clv: null }
  ];
  const s = summarise(lines);
  assert.equal(s.highlighted.lines, 1);
  assert.equal(s.positiveValue.lines, 2);
  assert.equal(s.all.settled, 2);
  assert.equal(s.all.winRate, 0.5);
  assert.ok(Math.abs(s.all.expectedWinRate - (0.6 + 0.4) / 2) < 1e-12);
  assert.equal(s.all.pending, 1);
  assert.match(formatReport({ days: ['2026-12-09'], summary: s }), /nothing here is proof/);
  assert.equal(s.all.beatClose, 0);
});
