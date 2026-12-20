import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { run } from '../hockey/daily-run.mjs';

// A price found for the first time is added only before face-off (20 Dec name fix).
test('prices: a game that already started gets its price for information only', async () => {
  const data = mkdtempSync(join(tmpdir(), 'hkp-'));
  const track = join(data, 'tracking', 'hockey'), odds = join(data, 'raw', 'hockey', 'odds');
  mkdirSync(track, { recursive: true }); mkdirSync(odds, { recursive: true });
  const day = '2026-12-20';
  const fc = (id, home, away, start) => ({ id, slateDay: day, league: 'ICEHL', start, home, away, model: 'test', frozenAt: '2026-12-20T06:30:00.000Z',
    regulation: { home: 0.5, draw: 0.2, away: 0.3 }, expectedGoals: { home: 3, away: 2.5, total: 5.5 }, over: { 4.5: 0.6, 5.5: 0.45, 6.5: 0.3 }, baseline: { regulation: { home: 0.45, draw: 0.21, away: 0.34 } } });
  writeFileSync(join(track, `forecasts-${day}.json`), JSON.stringify([
    fc('early', 'Vienna Capitals', 'EC Red Bull Salzburg', '2026-12-20T14:30:00.000Z'),
    fc('late', 'EC-KAC', 'Pioneers Vorarlberg', '2026-12-20T16:30:00.000Z'),
  ]));
  writeFileSync(join(odds, 'participants.json'), JSON.stringify({ 1: 'Vienna Capitals', 2: 'Red Bull Salzburg', 3: 'KAC Klagenfurt', 4: 'Pioneers Vorarlberg' }));
  const book = { 'betano.pt': { markets: { 153: { outcomes: { 153: { players: { 0: { price: 1.8 } } }, 154: { players: { 0: { price: 4.2 } } }, 155: { players: { 0: { price: 3.6 } } } } } } } };
  writeFileSync(join(odds, `snapshot-${day}-B.json.gz`), gzipSync(JSON.stringify([
    { fixtureId: 'f1', tournamentId: 256, startTime: '2026-12-20T14:30:00.000Z', participant1Id: 1, participant2Id: 2, bookmakerOdds: book },
    { fixtureId: 'f2', tournamentId: 256, startTime: '2026-12-20T16:30:00.000Z', participant1Id: 3, participant2Id: 4, bookmakerOdds: book },
  ])));
  writeFileSync(join(odds, `snapshot-${day}-B.meta.json`), JSON.stringify({ takenAt: '2026-12-20T12:00:00.000Z' }));
  const now = Date.parse('2026-12-20T15:05:00.000Z');
  await run({ data, now, leagues: [], log: () => {} });
  const pf = join(track, `prices-${day}.json`);
  assert.ok(existsSync(pf), 'prices file written');
  const prices = JSON.parse(readFileSync(pf, 'utf8'));
  assert.equal(prices.late.fixtureId, 'f2');
  assert.equal(prices.late.afterStart, undefined);
  assert.ok(prices.early.afterStart, 'started game: price kept for information only');
  const { priceUsable } = await import('../hockey/lines.mjs');
  assert.equal(priceUsable(prices.early, '2026-12-20T14:30:00.000Z'), false, 'never used for highlights or tracking');
  assert.equal(priceUsable(prices.late, '2026-12-20T16:30:00.000Z'), true);
});

test('hockey notice: highlights in today\'s priced games that have not started', async () => {
  const { hockeyNotice } = await import('../hockey/daily-run.mjs');
  const fc = (id, start, home) => ({ id, slateDay: '2026-12-21', league: 'Liiga', start, home, away: 'B', model: 'test',
    regulation: { home: 0.55, draw: 0.2, away: 0.25 }, expectedGoals: { home: 3, away: 2.5, total: 5.5 }, over: { 4.5: 0.6, 5.5: 0.45, 6.5: 0.3 },
    baseline: { regulation: { home: 0.45, draw: 0.21, away: 0.34 } } });
  const price = { takenAt: '2026-12-21T12:00:00Z', odds: { p1: 2.2, px: 4.2, p2: 3.3 } };
  const all = [fc('a', '2026-12-21T17:00:00Z', 'A1'), fc('b', '2026-12-21T12:30:00Z', 'A2'), fc('c', '2026-12-21T18:30:00Z', 'A3')];
  const m = hockeyNotice(all, { a: price, b: price }, Date.parse('2026-12-21T13:00:00Z'));
  assert.equal(m.title, '🏒 1 hockey highlight today', 'started game and unpriced game left out');
  assert.match(m.body, /First at 17:00 Lisbon \(Liiga\)/);
  assert.equal(hockeyNotice(all, {}, Date.parse('2026-12-21T13:00:00Z')), null);
});
