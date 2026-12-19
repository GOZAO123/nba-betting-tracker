// Hockey lines and highlight rule hk-hl-v1. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { gameLines, priceUsable, trackingOf, HL_RULE } from '../hockey/lines.mjs';

const f = { id: 'G1', league: 'SHL', slateDay: '2026-12-19', start: '2026-12-19T17:00:00Z', home: 'A', away: 'B',
  regulation: { home: 0.5, draw: 0.2, away: 0.3 }, baseline: { regulation: { home: 0.45, draw: 0.22, away: 0.33 } }, over: { 4.5: 0.6, 5.5: 0.4, 6.5: 0.2 } };
const price = { takenAt: '2026-12-19T12:00:01Z', odds: { p1: 2.2, px: 4.0, p2: 3.2, o45: 1.5, u45: 2.4, o55: 2.0, u55: 1.7, o65: 3.0, u65: 1.35 } };
const final = (h, a) => ({ status: 'final', regHome: h, regAway: a, decidedIn: h === a ? 'OT' : 'REG', homeGoals: h, awayGoals: a + (h === a ? 1 : 0) });

test('nine lines per game; value = chance × price − 1; best value per market highlighted', () => {
  const { lines } = gameLines(f, price, null);
  assert.equal(lines.length, 9);
  const one = lines.find((l) => l.mk === '1X2' && l.sel === '1');
  assert.equal(one.v, 0.1);
  assert.equal(one.hl, 1);
  // 1X2 values: 1 +10%, X −20%, 2 −4% → only "1". Totals: U5.5 0.6×1.7−1=+2% (no), O6.5 −40%, U4.5 −4%, O4.5 −10%, O5.5 −20%, U6.5 +8% → U6.5.
  assert.deepEqual(lines.filter((l) => l.hl).map((l) => `${l.mk}${l.sel}${l.ln ?? ''}`), ['1X21', 'TOTU6.5']);
  assert.equal(HL_RULE.minValue, 0.03);
});

test('a price seen after puck drop, or no price, gives no value and no highlight', () => {
  assert.equal(priceUsable({ ...price, takenAt: '2026-12-19T17:05:00Z' }, f.start), false);
  assert.equal(priceUsable({ source: 'owner screenshot', odds: { p1: 2 } }, f.start), true);
  const { lines } = gameLines(f, { ...price, takenAt: '2026-12-19T17:05:00Z' }, null);
  assert.ok(lines.every((l) => !l.hl && l.v === undefined && l.o === undefined));
});

test('settlement on the 60-minute score; void games give the stake back', () => {
  const won = gameLines(f, price, final(3, 1)).lines;
  assert.equal(won.find((l) => l.sel === '1').res, 'win');
  assert.equal(won.find((l) => l.sel === 'U' && l.ln === 6.5).res, 'win');
  assert.equal(won.find((l) => l.sel === 'O' && l.ln === 4.5).res, 'loss');
  const tied = gameLines(f, price, final(2, 2)).lines; // 2–2 after 60 min, won in overtime
  assert.equal(tied.find((l) => l.sel === 'X').res, 'win');
  assert.equal(tied.find((l) => l.sel === '1').res, 'loss');
  const v = gameLines(f, price, { status: 'other' }).lines;
  assert.ok(v.every((l) => l.res === 'void'));
  const pending = gameLines(f, price, { status: 'scheduled' }).lines;
  assert.ok(pending.every((l) => l.res === undefined));
});

test('tracking: highlight history with profit, calibration bins', () => {
  const t = trackingOf([f], new Map([['G1', final(3, 1)]]), { G1: price });
  assert.equal(t.history.length, 2);
  assert.deepEqual(t.history.map((r) => [r.sel, r.res, r.pf]), [['1', 'win', 1.2], ['U', 'win', 0.35]]);
  assert.equal(t.calib.all.reduce((s, b) => s + b[0], 0), 9);
  assert.equal(t.calib.hl.reduce((s, b) => s + b[0], 0), 2);
});
