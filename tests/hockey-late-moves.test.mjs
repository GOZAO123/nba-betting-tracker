import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priceAt, chancesAt, lateMovesReport } from '../hockey/late-moves.mjs';

const T = (iso, price, active = true) => ({ createdAt: iso, price, active });

test('price at a time: last active tick at or before it; suspended means no price', () => {
  const ticks = [T('2026-12-20T10:00:00Z', 2.7), T('2026-12-20T14:50:00Z', 2.55), T('2026-12-20T14:59:00Z', 2.5, false)];
  assert.equal(priceAt(ticks, Date.parse('2026-12-20T12:00:00Z')), 2.7);
  assert.equal(priceAt(ticks, Date.parse('2026-12-20T14:55:00Z')), 2.55);
  assert.equal(priceAt(ticks, Date.parse('2026-12-20T14:59:30Z')), null);
  assert.equal(priceAt(ticks, Date.parse('2026-12-20T09:00:00Z')), null);
});

test('margin-free chances and the report', () => {
  const h = { markets: {
    153: { outcomes: { 153: { players: { 0: [T('2026-12-20T10:00:00Z', 2.7), T('2026-12-20T14:50:00Z', 2.55)] } }, 154: { players: { 0: [T('2026-12-20T10:00:00Z', 3.85)] } }, 155: { players: { 0: [T('2026-12-20T10:00:00Z', 1.93)] } } } },
    1526: { outcomes: { 1526: { players: { 0: [T('2026-12-20T10:00:00Z', 1.88)] } }, 1527: { players: { 0: [T('2026-12-20T10:00:00Z', 1.82)] } } } } } };
  const a = chancesAt(h, Date.parse('2026-12-20T12:00:00Z')), b = chancesAt(h, Date.parse('2026-12-20T14:59:00Z'));
  assert.ok(Math.abs(a.home + a.draw + a.away - 1) < 1e-12);
  assert.ok(b.home > a.home, 'Vienna shortened: home chance up');
  const at = { snap: a, 120: a, 60: a, 30: a, 15: a, 5: b, 0: b };
  const g = { id: 'x', day: '2026-12-20', league: 'ICEHL', home: 'Vienna Capitals', away: 'EC Red Bull Salzburg', at,
    highlights: [{ mk: '1X2', sel: '1', o: 2.7, h: 'Vienna Capitals', a: 'EC Red Bull Salzburg', d: '2026-12-20' }] };
  const md = lateMovesReport([g], { now: Date.parse('2026-12-20T16:00:00Z') });
  assert.match(md, /Games with a price history: \*\*1\*\*/);
  assert.match(md, /15 min → 5 min \| 1 \| 1\.3 pp \| 0%/, '2.70 → 2.55 alone is 1.3 pp of margin-free chance');
  assert.match(md, /Towards us \(chance of our side went up ≥ 1 pp\): 1; against us/);
});
