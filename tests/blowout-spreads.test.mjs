// SYNTHETIC data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scoreboardSpreads, recordSpreads, captureSpreads, loadSpreads, blowoutTable, formatBlowoutTable, BLOWOUT_SPREAD, BLOWOUT_SINCE } from '../history/blowout-spreads.mjs';

const event = (id, home, away, spread, details, state = 'pre') => ({ id, date: '2026-12-18T00:00Z', competitions: [{
  status: { type: { state } }, competitors: [{ homeAway: 'home', team: { abbreviation: home } }, { homeAway: 'away', team: { abbreviation: away } }],
  odds: [{ spread, details, overUnder: 220.5, provider: { name: 'DraftKings' } }] }] });

test('the rule is fixed: 10+ points, from the 17 Dec slate', () => {
  assert.equal(BLOWOUT_SPREAD, 10);
  assert.equal(BLOWOUT_SINCE, '2026-12-17');
});

test('spreads from the scoreboard: home line, ESPN team codes, contradictions unknown', () => {
  const s = scoreboardSpreads({ events: [event('1', 'BOS', 'WSH', -11.5, 'BOS -11.5'), event('2', 'GS', 'LAL', 3, 'LAL -3'),
    event('3', 'NY', 'MIA', -4, 'MIA -4'), event('4', 'SA', 'UTAH', 0, 'EVEN')] });
  assert.deepEqual(s.map(g => [g.home, g.away, g.homeSpread]), [['BOS', 'WAS', -11.5], ['GSW', 'LAL', 3], ['NYK', 'MIA', null], ['SAS', 'UTA', 0]]);
});

test('the first pre-game reading is kept and never overwritten; started games are ignored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'spr-'));
  let spread = -11.5;
  let state = 'pre';
  const fetchImpl = async url => ({ ok: true, json: async () => ({ events: [event('1', 'BOS', 'WSH', spread, `BOS ${spread}`, state), event('2', 'CHI', 'ORL', -2, 'CHI -2', 'in')] }) });
  assert.equal(await captureSpreads({ trackingDir: dir, slateDays: ['2026-12-17'], nowMs: Date.parse('2026-12-17T21:31:00Z'), fetchImpl }), 1);
  spread = -14;
  assert.equal(await captureSpreads({ trackingDir: dir, slateDays: ['2026-12-17'], nowMs: Date.parse('2026-12-17T23:00:00Z'), fetchImpl }), 0);
  const saved = JSON.parse(readFileSync(join(dir, 'spreads', '2026-12-17.json'), 'utf8')).games['1'];
  assert.deepEqual([saved.homeSpread, saved.readAt], [-11.5, '2026-12-17T21:31:00.000Z']);
  assert.equal(recordSpreads(join(dir, 'x.json'), [{ eventId: '9', state: 'post', homeSpread: 1 }], 'now'), 0);
  assert.equal(loadSpreads(dir)['2026-12-17'].get('WAS').homeSpread, -11.5);
});

test('table: flagged vs not, by side, against the bookmaker; only from the start date', () => {
  const spreads = { '2026-12-17': new Map([['BOS', { homeSpread: -11.5 }], ['WAS', { homeSpread: -11.5 }], ['CHI', { homeSpread: -2 }]]) };
  const teams = new Map([[1, 'BOS'], [2, 'CHI'], [3, 'MIA']]);
  const l = o => ({ day: '2026-12-17', teamId: 1, playerId: 1, fixtureId: 'F', line: 10.5, over: 1.9, under: 1.9, side: 'over',
    result: 'win', actual: 12, profit: 0.9, highlight: false, ...o });
  const t = blowoutTable([l({ highlight: true }), l({ playerId: 2, actual: 5, result: 'loss', profit: -1 }),
    l({ teamId: 2, side: 'under', actual: 5 }), l({ teamId: 3 }), l({ day: '2026-12-15' }), l({ closingOnly: true })], spreads, teams);
  assert.equal(t.matched, 3);   // no spread for MIA; 15 Dec is before the start; closing-only lines aren't morning lines
  const flaggedOver = t.rows.find(r => r.flagged && r.side === 'over');
  assert.deepEqual([flaggedOver.lines, flaggedOver.highlights, flaggedOver.highlightWins], [2, 1, 1]);
  assert.ok(Math.abs(flaggedOver.happened - 0.5) < 1e-9 && Math.abs(flaggedOver.gap.mean - 0) < 1e-9);
  assert.equal(t.rows.find(r => !r.flagged && r.side === 'under').lines, 1);
  assert.match(formatBlowoutTable(t), /Spread 10\+ \| over \| 2/);
  assert.match(formatBlowoutTable(blowoutTable([], {}, teams)), /No settled line with a recorded spread yet/);
});
