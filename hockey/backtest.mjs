#!/usr/bin/env node
// NHL walk-forward backtest with a parameter search (Hockey Tracker, NBA-53).
//
//   node code/hockey/backtest.mjs --data . [--holdout]
//
// Retrospective: completed games are replayed, and each forecast uses only games from
// earlier dates. Ratings are refitted every 7 days (warm start), always on games before
// the forecast day.
//
// Splits (fixed in advance):
//   warm-up  2022-23            ratings only, never scored
//   tuning   2023-24 + 2024-25  every variant is scored here; the ranking comes from here
//   holdout  2025-26            scored ONCE, only with --holdout, for the 10 best tuning
//                               variants and the baseline. Never used to choose.
//
// Variant knobs:
//   halfLife   days for an old game to count half
//   ridge      pull of every rating towards league average
//   xgWeight   0 = ratings from goals, 1 = from MoneyPuck expected goals, between = mix
//   goalie     strength of the starting-goalie adjustment (goals saved above expected,
//              starter vs his team's usual goalies), 0 = off
//   b2b        penalty for a team playing the day after another game, 0 = off
// Market: regulation (60 min) 1X2 and total goals over 5.5, as Betano and bwin.pt settle.
// Caveat: the backtest uses the goalie who really started. Live, starters are confirmed
// only a few hours before the game, so live forecasts must wait for (or guess) the starter.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { regulationScore } from './poisson-model.mjs';

const DAY = 86_400_000;
const readGz = (f) => JSON.parse(gunzipSync(readFileSync(f)).toString('utf8'));

// ---------- data ----------
const MP_TEAM = { 'L.A': 'LAK', 'N.J': 'NJD', 'S.J': 'SJS', 'T.B': 'TBL', ARI: 'ARI', UTA: 'UTA' };

export function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = lines[0].split(',');
  return lines.slice(1).map((l) => { const v = l.split(','); return Object.fromEntries(head.map((h, i) => [h, v[i]])); });
}

/** MoneyPuck game rows (situation "all") -> Map(gameId -> { [teamAbbrev]: { xgf, xga } }) */
export function moneypuckXg(rows) {
  const out = new Map();
  for (const r of rows) {
    if (r.situation !== 'all' || !r.gameId) continue;
    const team = MP_TEAM[r.team ?? r.playerTeam] ?? (r.team ?? r.playerTeam);
    const xgf = Number(r.xGoalsFor), xga = Number(r.xGoalsAgainst);
    if (!Number.isFinite(xgf) || !Number.isFinite(xga)) continue;
    const id = `NHL-${r.gameId}`;
    if (!out.has(id)) out.set(id, {});
    out.get(id)[team] = { xgf, xga };
  }
  return out;
}

const toiMin = (t) => { if (!t) return 0; const [m, s] = String(t).split(':').map(Number); return (m || 0) + (s || 0) / 60; };
export function starterOf(list) {
  if (!list?.length) return null;
  return list.find((g) => g.starter === true) ?? [...list].sort((a, b) => toiMin(b.toi) - toiMin(a.toi))[0];
}

export function loadNhl(data) {
  const dir = join(data, 'raw', 'hockey', 'NHL');
  const seasons = ['20222023', '20232024', '20242025', '20252026'];
  const games = [];
  const goalies = {};
  for (const s of seasons) {
    const f = join(dir, `season-${s}.json.gz`);
    if (!existsSync(f)) continue;
    for (const g of readGz(f)) games.push({ ...g, season: s });
    const gf = join(dir, `goalies-${s}.json.gz`);
    if (existsSync(gf)) Object.assign(goalies, readGz(gf));
  }
  const mpFile = join(dir, 'moneypuck-all-teams.csv.gz');
  const xg = existsSync(mpFile) ? moneypuckXg(parseCsv(gunzipSync(readFileSync(mpFile)).toString('utf8'))) : new Map();
  const finals = games.filter((g) => g.status === 'final' && regulationScore(g)).sort((a, b) => a.startMs - b.startMs);
  for (const g of finals) {
    g.reg = regulationScore(g);
    const x = xg.get(g.id);
    g.xgHome = x?.[g.home]?.xgf ?? null;
    g.xgAway = x?.[g.away]?.xgf ?? null;
    const gl = goalies[g.id];
    g.goalieHome = starterOf(gl?.home);
    g.goalieAway = starterOf(gl?.away);
  }
  return { games: finals, coverage: { games: finals.length, xg: finals.filter((g) => g.xgHome != null).length, goalies: finals.filter((g) => g.goalieHome && g.goalieAway).length } };
}

// ---------- ratings (quasi-Poisson, fractional targets allowed) ----------
function fitRatings(rows, teams, { ridge, init, iterations }) {
  const att = { ...(init?.att ?? {}) }, def = { ...(init?.def ?? {}) };
  for (const t of teams) { att[t] ??= 0; def[t] ??= 0; }
  let mu = init?.mu ?? Math.log(3), home = init?.home ?? 0.05;
  const byTeam = new Map(teams.map((t) => [t, []]));
  rows.forEach((r, i) => { byTeam.get(r.h).push(i); byTeam.get(r.a).push(i); });
  for (let it = 0; it < iterations; it++) {
    let g1 = 0, h1 = 0, g2 = 0, h2 = 0;
    for (const r of rows) {
      const lh = Math.exp(mu + home + att[r.h] - def[r.a]), la = Math.exp(mu + att[r.a] - def[r.h]);
      g1 += r.w * (r.yh - lh + r.ya - la); h1 += r.w * (lh + la); g2 += r.w * (r.yh - lh); h2 += r.w * lh;
    }
    mu += g1 / h1; home += (g2 - 0.5 * home) / (h2 + 0.5);
    for (const t of teams) {
      let ga = -ridge * att[t], ha = ridge, gd = -ridge * def[t], hd = ridge;
      for (const i of byTeam.get(t)) {
        const r = rows[i];
        if (r.h === t) {
          const lh = Math.exp(mu + home + att[t] - def[r.a]), la = Math.exp(mu + att[r.a] - def[t]);
          ga += r.w * (r.yh - lh); ha += r.w * lh; gd -= r.w * (r.ya - la); hd += r.w * la;
        } else {
          const la = Math.exp(mu + att[t] - def[r.h]), lh = Math.exp(mu + home + att[r.h] - def[t]);
          ga += r.w * (r.ya - la); ha += r.w * la; gd -= r.w * (r.yh - lh); hd += r.w * lh;
        }
      }
      att[t] += ga / ha; def[t] += gd / hd;
    }
    const ma = teams.reduce((s, t) => s + att[t], 0) / teams.length, md = teams.reduce((s, t) => s + def[t], 0) / teams.length;
    for (const t of teams) { att[t] -= ma; def[t] -= md; }
    mu += ma - md;
  }
  return { mu, home, att, def };
}

// ---------- goalies: goals saved above expected per game, shrunk ----------
function goalieTable(past, halfLife, asOf, k = 12) {
  const tab = new Map(); // id -> { s, n }
  const teamTab = new Map(); // team -> { s, n } over its starters
  for (const g of past) {
    if (g.xgHome == null || g.xgAway == null) continue;
    const w = Math.pow(0.5, (asOf - g.startMs) / DAY / halfLife);
    for (const [gl, team, xgAgainst, gaReg] of [[g.goalieHome, g.home, g.xgAway, g.reg.away], [g.goalieAway, g.away, g.xgHome, g.reg.home]]) {
      if (!gl || toiMin(gl.toi) < 50) continue; // whole-game starters only
      const gsax = xgAgainst - (gl.goalsAgainst ?? gaReg);
      const e = tab.get(gl.id) ?? { s: 0, n: 0 }; e.s += w * gsax; e.n += w; tab.set(gl.id, e);
      const t = teamTab.get(team) ?? { s: 0, n: 0 }; t.s += w * gsax; t.n += w; teamTab.set(team, t);
    }
  }
  const rating = (id) => { const e = tab.get(id); return e ? e.s / (e.n + k) : 0; };
  const teamAvg = (team) => { const t = teamTab.get(team); return t ? t.s / (t.n + k) : 0; };
  return { rating, teamAvg };
}

// ---------- probabilities ----------
function pmf(l, n) { const p = [Math.exp(-l)]; for (let k = 1; k <= n; k++) p[k] = p[k - 1] * l / k; return p; }
export function probs(lh, la, drawFactor) {
  const N = 14, ph = pmf(lh, N), pa = pmf(la, N);
  let H = 0, D = 0, A = 0, over = 0;
  for (let i = 0; i <= N; i++) for (let j = 0; j <= N; j++) {
    const p = ph[i] * pa[j];
    if (i > j) H += p; else if (i === j) D += p; else A += p;
    if (i + j >= 6) over += p;
  }
  const z = H + D + A;
  const d = Math.min(0.6, (D / z) * drawFactor), rest = (H + A) / z;
  return { home: (H / z) / rest * (1 - d), draw: d, away: (A / z) / rest * (1 - d), over55: over / z };
}

// ---------- walk-forward ----------
/** Forecast every game in [from, to) with one fitted-ratings setting; goalie/b2b grids reuse the fits. */
export function walkForward(games, { from, to, halfLife, ridge, xgWeight, refitDays = 7, variants }) {
  const scored = variants.map(() => []);
  const fitFrom = from - 400 * DAY;
  let fit = null, fitDay = -Infinity, goal = null, drawFactor = 1;
  const lastPlayed = new Map();
  for (const g of games) if (g.startMs < from) { lastPlayed.set(g.home, g.startMs); lastPlayed.set(g.away, g.startMs); }
  const targets = games.filter((g) => g.startMs >= from && g.startMs < to);
  for (const g of targets) {
    const day = Math.floor(g.startMs / DAY) * DAY;
    if (day - fitDay >= refitDays * DAY) {
      const past = games.filter((x) => x.startMs < day && x.startMs >= fitFrom);
      const rows = past.map((x) => {
        const useXg = xgWeight > 0 && x.xgHome != null && x.xgAway != null;
        return {
          h: x.home, a: x.away, w: Math.pow(0.5, (day - x.startMs) / DAY / halfLife),
          yh: useXg ? (1 - xgWeight) * x.reg.home + xgWeight * x.xgHome : x.reg.home,
          ya: useXg ? (1 - xgWeight) * x.reg.away + xgWeight * x.xgAway : x.reg.away,
          draw: x.reg.home === x.reg.away,
        };
      });
      const teams = [...new Set(rows.flatMap((r) => [r.h, r.a]))].sort();
      fit = fitRatings(rows, teams, { ridge, init: fit, iterations: fit ? 25 : 150 });
      goal = goalieTable(past, Math.max(halfLife, 120), day);
      // draw calibration on the training games (weighted)
      let seen = 0, pred = 0;
      for (const r of rows) {
        const lh = Math.exp(fit.mu + fit.home + (fit.att[r.h] ?? 0) - (fit.def[r.a] ?? 0)), la = Math.exp(fit.mu + (fit.att[r.a] ?? 0) - (fit.def[r.h] ?? 0));
        seen += r.w * (r.draw ? 1 : 0); pred += r.w * probs(lh, la, 1).draw;
      }
      drawFactor = Math.min(1.6, Math.max(0.8, seen / pred));
      fitDay = day;
    }
    const outcome = g.reg.home > g.reg.away ? 'home' : g.reg.home === g.reg.away ? 'draw' : 'away';
    const b2bH = lastPlayed.has(g.home) && g.startMs - lastPlayed.get(g.home) < 1.6 * DAY;
    const b2bA = lastPlayed.has(g.away) && g.startMs - lastPlayed.get(g.away) < 1.6 * DAY;
    const gh = g.goalieHome ? goal.rating(g.goalieHome.id) - goal.teamAvg(g.home) : 0;
    const ga = g.goalieAway ? goal.rating(g.goalieAway.id) - goal.teamAvg(g.away) : 0;
    const baseH = fit.mu + fit.home + (fit.att[g.home] ?? 0) - (fit.def[g.away] ?? 0);
    const baseA = fit.mu + (fit.att[g.away] ?? 0) - (fit.def[g.home] ?? 0);
    const goalsPerTeam = Math.exp(fit.mu);
    variants.forEach((v, i) => {
      let lh = baseH, la = baseA;
      // a better-than-usual away goalie lowers home goals, and the reverse
      lh -= v.goalie * ga / goalsPerTeam; la -= v.goalie * gh / goalsPerTeam;
      if (b2bH) { lh -= v.b2b; la += v.b2b; }
      if (b2bA) { la -= v.b2b; lh += v.b2b; }
      const p = probs(Math.exp(lh), Math.exp(la), drawFactor);
      scored[i].push({ id: g.id, season: g.season, p, outcome, total: g.reg.home + g.reg.away });
    });
    lastPlayed.set(g.home, g.startMs); lastPlayed.set(g.away, g.startMs);
  }
  return scored;
}

// ---------- scoring ----------
export function score(rows) {
  const n = rows.length;
  let ll = 0, br = 0, llTot = 0;
  for (const r of rows) {
    ll -= Math.log(Math.max(r.p[r.outcome], 1e-12));
    br += ['home', 'draw', 'away'].reduce((s, k) => s + (r.p[k] - (k === r.outcome ? 1 : 0)) ** 2, 0);
    const o = r.total > 5.5;
    llTot -= Math.log(Math.max(o ? r.p.over55 : 1 - r.p.over55, 1e-12));
  }
  return { n, logLoss: ll / n, brier: br / n, logLossTotals: llTot / n };
}

/** How often each side really won, by the model's chance for it (underdogs included). */
export function calibration(rows, edges = [0, 0.15, 0.25, 0.35, 0.45, 0.55, 0.7, 1]) {
  const bins = edges.slice(0, -1).map((lo, i) => ({ lo, hi: edges[i + 1], n: 0, pred: 0, won: 0 }));
  for (const r of rows) for (const k of ['home', 'away', 'draw']) {
    const p = r.p[k], b = bins.find((x) => p >= x.lo && p < x.hi);
    b.n++; b.pred += p; b.won += r.outcome === k ? 1 : 0;
  }
  return bins.filter((b) => b.n).map((b) => ({ range: `${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}%`, n: b.n, predicted: b.pred / b.n, actual: b.won / b.n }));
}

/** Paired bootstrap of the log-loss difference (variant minus baseline); negative = better. */
export function bootstrapDiff(a, b, reps = 1000, seed = 1) {
  const d = a.map((r, i) => -Math.log(Math.max(r.p[r.outcome], 1e-12)) + Math.log(Math.max(b[i].p[b[i].outcome], 1e-12)));
  let s = seed; const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const means = [];
  for (let k = 0; k < reps; k++) { let t = 0; for (let i = 0; i < d.length; i++) t += d[Math.floor(rnd() * d.length)]; means.push(t / d.length); }
  means.sort((x, y) => x - y);
  return { mean: d.reduce((x, y) => x + y, 0) / d.length, lo: means[Math.floor(reps * 0.025)], hi: means[Math.floor(reps * 0.975)] };
}

// ---------- search ----------
// Grid v2 (18 Dec): a first trial on partial data put the best settings at the edge of
// the v1 grid (long half-life, low ridge, highest b2b) and showed goalie 0.5+ hurting,
// so the grid moved to cover those edges. Tuning seasons only; the holdout is untouched.
export const GRID = {
  halfLife: [120, 250, 400],
  ridge: [5, 15, 40],
  xgWeight: [0.25, 0.5, 0.75],
  goalie: [0, 0.25, 0.5, 1],
  b2b: [0, 0.06, 0.1, 0.14],
};

const SPLITS = {
  tuning: [Date.parse('2023-10-01'), Date.parse('2025-07-01')],
  holdout: [Date.parse('2025-10-01'), Date.parse('2026-07-01')],
};

function runSplit(games, [from, to], fitCombos, variantsFor) {
  const results = [];
  for (const fc of fitCombos) {
    const variants = variantsFor(fc);
    const scored = walkForward(games, { from, to, ...fc, variants });
    variants.forEach((v, i) => results.push({ ...fc, ...v, rows: scored[i] }));
  }
  return results;
}

const pct = (x) => `${(100 * x).toFixed(1)}%`;
const f3 = (x) => x.toFixed(4);

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' }, holdout: { type: 'boolean', default: false } } });
  const { games, coverage } = loadNhl(values.data);
  console.log(`NHL games ${coverage.games}, with xG ${coverage.xg}, with both starting goalies ${coverage.goalies}`);
  const fitCombos = [];
  for (const halfLife of GRID.halfLife) for (const ridge of GRID.ridge) for (const xgWeight of GRID.xgWeight) fitCombos.push({ halfLife, ridge, xgWeight });
  const sub = []; for (const goalie of GRID.goalie) for (const b2b of GRID.b2b) sub.push({ goalie, b2b });
  const t0 = Date.now();
  const tuning = runSplit(games, SPLITS.tuning, fitCombos, () => sub);
  console.log(`Tuning: ${tuning.length} variants in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

  // Baseline: league-average game (no team ratings), same draw calibration and home ice.
  const base = runSplit(games, SPLITS.tuning, [{ halfLife: 120, ridge: 1e9, xgWeight: 0 }], () => [{ goalie: 0, b2b: 0 }])[0];
  const baseScore = score(base.rows);
  const ranked = tuning.map((v) => ({ v, s: score(v.rows) })).sort((a, b) => a.s.logLoss - b.s.logLoss);
  const top = ranked.slice(0, 10);

  const L = ['# NHL backtest: parameter search', '',
    'Retrospective walk-forward: every forecast uses only games from earlier dates. Market: regulation (60 min) 1X2 and total goals over 5.5.',
    `Data: ${coverage.games} games, ${coverage.xg} with MoneyPuck expected goals (free for non-commercial use, credit MoneyPuck.com), ${coverage.goalies} with both starting goalies.`,
    `Variants tried: ${tuning.length} (${Object.entries(GRID).map(([k, v]) => `${k} ${v.join('/')}`).join('; ')}).`,
    'Caveat: the backtest knows who really started in goal. Live, that is only known a few hours before the game.', '',
    `## Tuning seasons 2023-24 + 2024-25 (${baseScore.n} games)`, '',
    `Baseline (every game a league-average game): log loss ${f3(baseScore.logLoss)}, totals log loss ${f3(baseScore.logLossTotals)}.`, '',
    '| # | half-life | ridge | xG weight | goalie | b2b | log loss 1X2 | vs baseline (95% interval) | Brier | log loss over 5.5 |', '|---|---|---|---|---|---|---|---|---|---|'];
  top.forEach(({ v, s }, i) => {
    const d = bootstrapDiff(v.rows, base.rows);
    L.push(`| ${i + 1} | ${v.halfLife} | ${v.ridge} | ${v.xgWeight} | ${v.goalie} | ${v.b2b} | ${f3(s.logLoss)} | ${f3(d.mean)} (${f3(d.lo)} to ${f3(d.hi)}) | ${f3(s.brier)} | ${f3(s.logLossTotals)} |`);
  });
  const worst = ranked[ranked.length - 1];
  L.push('', `Worst variant: ${f3(worst.s.logLoss)}. Spread between best and worst shows how much the knobs matter.`, '');
  // What each knob does on its own (average over the others)
  L.push('## Effect of each knob (average log loss over all other settings)', '');
  for (const k of Object.keys(GRID)) {
    L.push(`- **${k}**: ` + GRID[k].map((val) => { const xs = ranked.filter((r) => r.v[k] === val); return `${val} → ${f3(xs.reduce((s, r) => s + r.s.logLoss, 0) / xs.length)}`; }).join(', '));
  }
  L.push('', '## Calibration of the best variant (tuning seasons)', '', 'For every side of every game (home, draw, away): when the model said this chance, how often did it happen?', '', '| Model chance | Sides | Average model chance | Actually happened |', '|---|---|---|---|');
  for (const c of calibration(top[0].v.rows)) L.push(`| ${c.range} | ${c.n} | ${pct(c.predicted)} | ${pct(c.actual)} |`);

  if (values.holdout) {
    const hb = runSplit(games, SPLITS.holdout, [{ halfLife: 120, ridge: 1e9, xgWeight: 0 }], () => [{ goalie: 0, b2b: 0 }])[0];
    const hbs = score(hb.rows);
    L.push('', `## Holdout season 2025-26 (scored once, ${hbs.n} games)`, '', `Baseline log loss ${f3(hbs.logLoss)}.`, '', '| Tuning rank | log loss 1X2 | vs baseline (95% interval) | log loss over 5.5 |', '|---|---|---|---|');
    for (const [i, { v }] of top.entries()) {
      const r = runSplit(games, SPLITS.holdout, [{ halfLife: v.halfLife, ridge: v.ridge, xgWeight: v.xgWeight }], () => [{ goalie: v.goalie, b2b: v.b2b }])[0];
      const s = score(r.rows), d = bootstrapDiff(r.rows, hb.rows);
      L.push(`| ${i + 1} | ${f3(s.logLoss)} | ${f3(d.mean)} (${f3(d.lo)} to ${f3(d.hi)}) | ${f3(s.logLossTotals)} |`);
      if (i === 0) {
        L.push('', 'Calibration of the tuning winner on the holdout:', '', '| Model chance | Sides | Average model chance | Actually happened |', '|---|---|---|---|');
        for (const c of calibration(r.rows)) L.push(`| ${c.range} | ${c.n} | ${pct(c.predicted)} | ${pct(c.actual)} |`);
        L.push('');
      }
    }
  }
  const out = join(values.data, 'tracking', 'hockey');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, values.holdout ? 'backtest-nhl-holdout.md' : 'backtest-nhl.md'), L.join('\n') + '\n');
  writeFileSync(join(out, 'backtest-nhl-top.json'), JSON.stringify(top.map(({ v, s }) => ({ halfLife: v.halfLife, ridge: v.ridge, xgWeight: v.xgWeight, goalie: v.goalie, b2b: v.b2b, ...s })), null, 1) + '\n');
  console.log(L.slice(0, 30).join('\n'));
}

if (process.argv[1]?.endsWith('backtest.mjs')) main().catch((e) => { console.error(e); process.exit(1); });
