import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slimApiSportsGame } from '../hockey/backfill-europe.mjs';
import { walkForward, score, verdict } from '../hockey/backtest-europe.mjs';

const asGame = (over = {}) => ({
  id: 1, timestamp: 1726590600, week: '1', status: { short: 'FT' }, league: { season: 2024 },
  teams: { home: { name: 'Sparta Prague' }, away: { name: 'Trinec' } }, scores: { home: 3, away: 0 },
  periods: { first: '1-0', second: '0-0', third: '2-0', overtime: null, penalties: null }, ...over,
});

test('api-sports game: 60-minute score from the period scores', () => {
  const g = slimApiSportsGame(asGame(), 'CZ');
  assert.deepEqual([g.regHome, g.regAway, g.decidedIn, g.home, g.startMs], [3, 0, 'REG', 'Sparta Prague', 1726590600000]);
  const ot = slimApiSportsGame(asGame({ status: { short: 'AOT' }, scores: { home: 2, away: 3 }, periods: { first: '1-1', second: '0-1', third: '1-0', overtime: '0-1' } }), 'CZ');
  assert.deepEqual([ot.regHome, ot.regAway, ot.decidedIn], [2, 2, 'OT']);
  const so = slimApiSportsGame(asGame({ status: { short: 'AP' }, scores: { home: 3, away: 2 }, periods: { first: '0-1', second: '1-0', third: '1-1', overtime: '0-0', penalties: '1-0' } }), 'CZ');
  assert.equal(so.decidedIn, 'SO');
});

test('api-sports game: unfinished or contradictory records are left out', () => {
  assert.equal(slimApiSportsGame(asGame({ status: { short: 'NS' } }), 'CZ'), null);
  assert.equal(slimApiSportsGame(asGame({ scores: { home: 4, away: 0 } }), 'CZ'), null, 'periods do not add up');
  assert.equal(slimApiSportsGame(asGame({ status: { short: 'AOT' } }), 'CZ'), null, 'overtime but not tied after 60 minutes');
  assert.equal(slimApiSportsGame(asGame({ periods: { first: '1-0', second: null, third: '2-0' } }), 'CZ'), null);
});

// Synthetic league: 6 teams, team T0 much stronger. Deterministic.
function league(days = 120) {
  const teams = ['T0', 'T1', 'T2', 'T3', 'T4', 'T5'];
  const games = [];
  let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let d = 0; d < days; d++) {
    const i = d % 6, j = (d * 5 + 1) % 6;
    if (i === j) continue;
    const strong = (t) => (t === 'T0' ? 2 : 0);
    const hg = Math.floor(rnd() * 3) + strong(teams[i]), ag = Math.floor(rnd() * 3) + strong(teams[j]);
    games.push({ id: `g${d}`, startMs: Date.UTC(2025, 8, 1) + d * 86_400_000 + 18 * 3_600_000, home: teams[i], away: teams[j],
      homeGoals: hg, awayGoals: ag, regHome: hg, regAway: ag, decidedIn: hg === ag ? 'OT' : 'REG' });
    if (hg === ag) games.at(-1).homeGoals += 1;
  }
  return games;
}

test('walk-forward: a game\u2019s forecast never uses its own result or later games', () => {
  const games = league();
  const a = walkForward(games);
  const target = a[Math.floor(a.length / 2)];
  // Change the target game's result and every later game: its forecast must not move.
  const changed = games.map((g) => (g.startMs >= target.startMs ? { ...g, homeGoals: 9, awayGoals: 0, regHome: 9, regAway: 0, decidedIn: 'REG' } : g));
  const b = walkForward(changed).find((r) => r.id === target.id);
  assert.deepEqual(b.m, target.m);
  assert.deepEqual(b.b, target.b);
});

test('walk-forward: teams need earlier games before they are forecast; the strong team is found', () => {
  const games = league();
  const recs = walkForward(games, { minTeamGames: 5 });
  assert.ok(recs.length > 0 && recs.length < games.length);
  assert.ok(recs[0].startMs > games[8].startMs, 'first weeks skipped');
  const t0Home = recs.filter((r) => r.home === 'T0');
  assert.ok(t0Home.every((r) => r.m.home > r.b.home), 'model rates the strong team above the league average');
  const s = score(recs);
  assert.ok(s.ll1x2.gain.mean > 0, 'model beats the league-average guess on a league with a clear favourite');
  assert.equal(verdict({ n: 10, mean: 1, lo: 1, hi: 1 }), 'too few games');
  assert.equal(verdict({ n: 100, mean: 0.02, lo: 0.01, hi: 0.03 }), 'better than baseline');
  assert.equal(verdict({ n: 100, mean: 0, lo: -0.01, hi: 0.01 }), 'no clear difference');
});

test('European model: half team effect on totals leaves 1X2 unchanged and pulls totals towards the league', async () => {
  const { fitModel, predictGame, EU_V1 } = await import('../hockey/poisson-model.mjs');
  const games = league();
  const asOf = games.at(-1).startMs + 86_400_000;
  const full = fitModel(games, asOf);
  const half = { ...full, totalsTeamEffect: EU_V1.totalsTeamEffect };
  const avg = { ...full, att: { ...full.att, T0: 0, T1: 0 }, def: { ...full.def, T0: 0, T1: 0 } };
  const a = predictGame(full, 'T0', 'T1'), b = predictGame(half, 'T0', 'T1'), c = predictGame(avg, 'T0', 'T1');
  assert.deepEqual(b.regulation, a.regulation, '1X2 identical');
  assert.deepEqual(b.expectedGoals, a.expectedGoals);
  for (const line of [4.5, 5.5, 6.5]) {
    const lo = Math.min(a.over[line], c.over[line]), hi = Math.max(a.over[line], c.over[line]);
    assert.ok(b.over[line] > lo && b.over[line] < hi, `over ${line} between league average and full team effect`);
  }
  assert.equal(EU_V1.totalsTeamEffect, 0.5);
});

test('European model v3: half-life 250, ridge 40, half team effect on totals, draws pulled together', async () => {
  const { EU_V1, fitModel, predictGame } = await import('../hockey/poisson-model.mjs');
  assert.deepEqual(EU_V1, { version: 'hockey-eu-v3', halfLifeDays: 250, ridge: 40, totalsTeamEffect: 0.5, drawRecal: { a: -0.5, b: 0.6 } });
  const games = league();
  const m = fitModel(games, games.at(-1).startMs + 86_400_000);
  const plain = predictGame(m, 'T0', 'T1'), recal = predictGame({ ...m, drawRecal: EU_V1.drawRecal }, 'T0', 'T1');
  const sum = (p) => p.home + p.draw + p.away;
  assert.ok(Math.abs(sum(recal.regulation) - 1) < 1e-9);
  assert.ok(Math.abs(recal.regulation.home / recal.regulation.away - plain.regulation.home / plain.regulation.away) < 1e-9, 'home/away ratio kept');
  for (const k of Object.keys(plain.over)) assert.ok(Math.abs(recal.over[k] - plain.over[k]) < 1e-12, 'totals unchanged');
  // A low draw chance moves up, a high one down (towards about 21%).
  const sg = (x) => 1 / (1 + Math.exp(-x)), lg = (x) => Math.log(x / (1 - x));
  assert.ok(sg(-0.5 + 0.6 * lg(0.15)) > 0.15 && sg(-0.5 + 0.6 * lg(0.28)) < 0.28);
});
