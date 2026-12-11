import test from 'node:test';
import assert from 'node:assert/strict';
import { extractGameLines, collectGameLines } from '../history/espn-game-lines.mjs';

// Synthetic ESPN summary (made-up teams and players).
const summary = (pick = {}) => ({
  header: { id: '9001', competitions: [{ status: { type: { completed: true } }, competitors: [
    { homeAway: 'home', score: '101', team: { id: '1', abbreviation: 'AAA' } },
    { homeAway: 'away', score: '99', team: { id: '2', abbreviation: 'BBB' } }] }] },
  pickcenter: [{ provider: { name: 'Book' }, details: 'BBB -3.5', spread: 3.5, overUnder: 221.5,
    homeTeamOdds: { favorite: false }, awayTeamOdds: { favorite: true }, ...pick }],
  boxscore: { players: [{ team: { abbreviation: 'AAA' }, statistics: [{ labels: ['MIN', 'PTS'], athletes: [
    { athlete: { id: '11', displayName: 'Starter One' }, starter: true, stats: ['34', '20'] },
    { athlete: { id: '12', displayName: 'Bench Two' }, starter: false, didNotPlay: true, stats: [] }] }] }] }
});

test('spread, total and favourite; home spread positive when the away team is favoured', () => {
  const g = extractGameLines(summary(), '2026-11-01');
  assert.deepEqual(g.odds, { provider: 'Book', details: 'BBB -3.5', overUnder: 221.5, favorite: 'BBB', homeSpread: 3.5 });
  assert.equal(g.home.abbr, 'AAA');
  assert.equal(g.completed, true);
});

test('home favourite gives a negative home spread; no pickcenter gives no odds', () => {
  const g = extractGameLines(summary({ homeTeamOdds: { favorite: true }, awayTeamOdds: { favorite: false } }), '2026-11-01');
  assert.equal(g.odds.homeSpread, -3.5);
  const none = summary(); delete none.pickcenter;
  assert.equal(extractGameLines(none, '2026-11-01').odds, null);
});

test('starters, minutes and did-not-play', () => {
  const g = extractGameLines(summary(), '2026-11-01');
  assert.deepEqual(g.players.map(p => [p.name, p.starter, p.minutes, p.didNotPlay]), [['Starter One', true, 34, false], ['Bench Two', false, null, true]]);
});

test('collect skips games already in the file and unfinished games', async () => {
  const calls = [];
  const fetchImpl = async url => { calls.push(url); return { ok: true, json: async () => url.includes('scoreboard')
    ? { events: [{ id: '9001', status: { type: { completed: true } } }, { id: '9002', status: { type: { completed: false } } }] } : summary() }; };
  const out = await collectGameLines({ from: '2026-11-01', to: '2026-11-02', existing: [{ eventId: '9001', gameDate: '2026-11-01' }], fetchImpl, pauseMs: 0, log: () => {} });
  assert.equal(out.fetched, 0);
  assert.equal(calls.filter(u => u.includes('summary')).length, 0);
  assert.equal(out.games.length, 1);
});

import { gameLineIndex, features } from '../history/minutes-study.mjs';
test('game line index gives each team its own spread (NBA abbreviations)', () => {
  const idx = gameLineIndex([{ gameDate: '2026-11-01', home: { abbr: 'NY' }, away: { abbr: 'GS' }, odds: { homeSpread: -4.5, overUnder: 220 } }]);
  assert.deepEqual(idx.get('2026-11-01|NYK'), { teamSpread: -4.5, total: 220 });
  assert.deepEqual(idx.get('2026-11-01|GSW'), { teamSpread: 4.5, total: 220 });
  assert.deepEqual(features({ teamSpread: -16, total: 238, projMinutes: 34 }), [1, 1, 1, 1]);
});
