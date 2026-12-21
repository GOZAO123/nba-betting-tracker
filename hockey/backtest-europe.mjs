// Walk-forward backtest of the European hockey model (Hockey Tracker, NBA-61).
// Retrospective: completed games are replayed, and each game is forecast only from games
// on earlier days, exactly as the live run fits the European model (EU_V1) every day.
//
//   node hockey/backtest-europe.mjs --data <nba-betting-data checkout>
//
// Two separate histories per league, never mixed (team names differ between sources):
//   api-sports   seasons 2022-23 to 2024-25 (backfill-europe.mjs)
//   league site  2025-26 and the current season, the same files the live run uses
// Markets: the 60-minute 1X2 and total goals over 5.5, as Betano and bwin.pt settle them.
// Baseline: the league-average guess, i.e. the share of home wins, draws, away wins and
// overs among the league's games of the previous 365 days. The model must beat it.
// Writes tracking/hockey/backtest-europe.md and backtest-europe.json.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { fitModel, predictGame, regulationScore, EU_V1 } from './poisson-model.mjs';
import { tasrGames, skLeagueGames } from './sk-tasr.mjs';

const DAY = 86_400_000;
export const EU_LEAGUES = Object.freeze(['Liiga', 'DEL', 'CZ', 'SK', 'SHL', 'ICEHL', 'DK', 'NLA']);
export const MIN_TEAM_GAMES = 5; // each team needs this many earlier games in the history before its games count
const readGz = (f) => JSON.parse(gunzipSync(readFileSync(f)).toString('utf8'));
const clamp = (p) => Math.min(1 - 1e-6, Math.max(1e-6, p));

/** Finished games of one league, as separate histories { name, games }. */
export function loadHistories(data, league) {
  const out = [];
  const asDir = join(data, 'raw', 'hockey', 'apisports');
  if (existsSync(asDir)) {
    const files = readdirSync(asDir).filter((f) => f.startsWith(`${league}-`) && f.endsWith('.json.gz')).sort();
    const games = files.flatMap((f) => readGz(join(asDir, f)));
    if (games.length) out.push({ name: 'api-sports', games });
  }
  const dir = join(data, 'raw', 'hockey', league);
  if (league === 'SK') {
    const f = join(dir, 'tasr.json.gz');
    // TASR reports carry the publication time, not the face-off: about 3 hours earlier is used
    // as the game time (reports come out the same evening). Contradictory reports are left out.
    if (existsSync(f)) out.push({ name: 'league site', games: skLeagueGames(tasrGames(readGz(f).results ?? [])).filter((g) => !g.conflict)
      .map((g, k) => ({ ...g, id: g.id ?? `SK-TASR-${g.articleId ?? k}`, startMs: g.startMs ?? g.firstSeen - 3 * 3_600_000 })) });
  } else if (existsSync(dir)) {
    const files = readdirSync(dir).filter((f) => /^(season-\d+|current)\.json\.gz$/.test(f)).sort();
    const games = files.flatMap((f) => readGz(join(dir, f)));
    if (games.length) out.push({ name: 'league site', games });
  }
  for (const h of out) {
    const seen = new Set();
    h.games = h.games.filter((g) => Number.isFinite(g.startMs) && regulationScore(g) && !seen.has(g.id) && seen.add(g.id)).sort((a, b) => a.startMs - b.startMs);
  }
  return out;
}

const seasonOf = (ms) => { const d = new Date(ms); const y = d.getUTCFullYear(); return d.getUTCMonth() >= 6 ? `${y}-${String(y + 1).slice(2)}` : `${y - 1}-${String(y).slice(2)}`; };

/** Walk forward through one history. Returns one record per forecast game. */
export function walkForward(games, { settings = EU_V1, totalsTeamEffect = EU_V1.totalsTeamEffect, drawRecal = EU_V1.drawRecal, minTeamGames = MIN_TEAM_GAMES, line = 5.5 } = {}) {
  const out = [];
  const days = [...new Set(games.map((g) => Math.floor(g.startMs / DAY)))].sort((a, b) => a - b);
  const count = new Map();
  let i = 0;
  for (const day of days) {
    const asOf = day * DAY;
    const today = [];
    while (i < games.length && Math.floor(games[i].startMs / DAY) === day) today.push(games[i++]);
    const past = games.filter((g) => g.startMs < asOf);
    const ready = today.filter((g) => (count.get(g.home) ?? 0) >= minTeamGames && (count.get(g.away) ?? 0) >= minTeamGames);
    if (ready.length) {
      const model = { ...fitModel(past, asOf, settings), totalsTeamEffect, drawRecal };
      // Baseline: the league's own shares over the previous 365 days (+1 smoothing).
      const recent = past.filter((g) => g.startMs >= asOf - 365 * DAY).map(regulationScore);
      const n = recent.length;
      const base = {
        home: (recent.filter((r) => r.home > r.away).length + 1) / (n + 3),
        draw: (recent.filter((r) => r.home === r.away).length + 1) / (n + 3),
        away: (recent.filter((r) => r.home < r.away).length + 1) / (n + 3),
        over: (recent.filter((r) => r.home + r.away > line).length + 1) / (n + 2),
      };
      for (const g of ready) {
        const p = predictGame(model, g.home, g.away, [line]);
        if (!p) continue;
        const r = regulationScore(g);
        const outcome = r.home > r.away ? 'home' : r.home === r.away ? 'draw' : 'away';
        out.push({ id: g.id, startMs: g.startMs, season: seasonOf(g.startMs), home: g.home, away: g.away, outcome, over: r.home + r.away > line,
          m: { ...p.regulation, over: p.over[line] }, b: base });
      }
    }
    for (const g of today) { count.set(g.home, (count.get(g.home) ?? 0) + 1); count.set(g.away, (count.get(g.away) ?? 0) + 1); }
  }
  return out;
}

const ll1x2 = (p, o) => -Math.log(clamp(p[o]));
const llOver = (p, over) => -Math.log(clamp(over ? p.over : 1 - p.over));
const brier = (p, o) => ['home', 'draw', 'away'].reduce((s, k) => s + (p[k] - (k === o ? 1 : 0)) ** 2, 0);

function meanCi(xs) {
  const n = xs.length; if (!n) return { mean: null, lo: null, hi: null, n };
  const mean = xs.reduce((s, x) => s + x, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, n - 1));
  const half = 1.96 * sd / Math.sqrt(n);
  return { mean, lo: mean - half, hi: mean + half, n };
}

/** Scores for a list of forecast records. Differences are baseline minus model: above 0 = model better. */
export function score(recs) {
  const d1 = recs.map((r) => ll1x2(r.b, r.outcome) - ll1x2(r.m, r.outcome));
  const dO = recs.map((r) => llOver(r.b, r.over) - llOver(r.m, r.over));
  const avg = (f) => recs.length ? recs.reduce((s, r) => s + f(r), 0) / recs.length : null;
  // Calibration of the model's favourite (top 1X2 outcome) and of the draw and over.
  const fav = (r) => ['home', 'draw', 'away'].reduce((a, k) => (r.m[k] > r.m[a] ? k : a), 'home');
  const buckets = [[0, 0.4], [0.4, 0.45], [0.45, 0.5], [0.5, 0.55], [0.55, 0.6], [0.6, 1]].map(([lo, hi]) => {
    const rs = recs.filter((r) => r.m[fav(r)] >= lo && r.m[fav(r)] < hi);
    return { lo, hi, n: rs.length, predicted: rs.length ? rs.reduce((s, r) => s + r.m[fav(r)], 0) / rs.length : null, actual: rs.length ? rs.filter((r) => r.outcome === fav(r)).length / rs.length : null };
  });
  return {
    n: recs.length,
    ll1x2: { model: avg((r) => ll1x2(r.m, r.outcome)), base: avg((r) => ll1x2(r.b, r.outcome)), gain: meanCi(d1) },
    brier: { model: avg((r) => brier(r.m, r.outcome)), base: avg((r) => brier(r.b, r.outcome)) },
    over: { model: avg((r) => llOver(r.m, r.over)), base: avg((r) => llOver(r.b, r.over)), gain: meanCi(dO), predicted: avg((r) => r.m.over), actual: avg((r) => (r.over ? 1 : 0)) },
    draw: { predicted: avg((r) => r.m.draw), actual: avg((r) => (r.outcome === 'draw' ? 1 : 0)) },
    home: { predicted: avg((r) => r.m.home), actual: avg((r) => (r.outcome === 'home' ? 1 : 0)) },
    favourite: buckets,
  };
}

const f3 = (x) => (x === null ? '–' : x.toFixed(3));
const f4 = (x) => (x === null ? '–' : x.toFixed(4));
const pc = (x) => (x === null ? '–' : `${Math.round(100 * x)}%`);
const sgn = (x) => (x === null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(4)}`);
export function verdict(g) {
  if (!g || g.n < 50 || g.mean === null) return 'too few games';
  if (g.lo > 0) return 'better than baseline';
  if (g.hi < 0) return 'worse than baseline';
  return 'no clear difference';
}

export function report(results, { now = Date.now() } = {}) {
  const L = [];
  L.push('# European hockey backtest (NBA-61)', '');
  L.push(`Generated ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC. Model ${EU_V1.version} (the live European model: hockey-poisson-v0 fit with half-life ${EU_V1.halfLifeDays} days and ridge ${EU_V1.ridge}, team effect on total goals ×${EU_V1.totalsTeamEffect}, draws pulled together a=${EU_V1.drawRecal.a}, b=${EU_V1.drawRecal.b}). **Retrospective walk-forward:** every game is forecast only from games on earlier days. Markets: 60-minute 1X2 and total goals over 5.5.`, '');
  L.push(`Baseline = league-average guess (shares of home wins, draws, away wins and overs over the previous 365 days). "Gain" = baseline log loss minus model log loss per game, with a 95% interval: above 0 means the model is better. A team's games count only after it has ${MIN_TEAM_GAMES} earlier games in that history, so each history's first weeks are skipped.`, '');
  L.push('## Summary', '');
  L.push('| League | Games | 1X2 log loss model / baseline | 1X2 gain (95% interval) | 1X2 verdict | Over 5.5 gain (95% interval) | Over 5.5 verdict |');
  L.push('| --- | ---: | --- | --- | --- | --- | --- |');
  for (const r of results) {
    const s = r.all;
    L.push(`| ${r.league} | ${s.n} | ${f3(s.ll1x2.model)} / ${f3(s.ll1x2.base)} | ${sgn(s.ll1x2.gain.mean)} (${sgn(s.ll1x2.gain.lo)} to ${sgn(s.ll1x2.gain.hi)}) | ${verdict(s.ll1x2.gain)} | ${sgn(s.over.gain.mean)} (${sgn(s.over.gain.lo)} to ${sgn(s.over.gain.hi)}) | ${verdict(s.over.gain)} |`);
  }
  const pooled = results.find((r) => r.league === 'All European');
  L.push('', 'How to read the gain: 0.01 per game is a small but real improvement for 1X2 in hockey; the NHL model gained about 0.02 on its tuning seasons and much less on its unseen season.', '');
  for (const r of results) {
    L.push(`## ${r.league}`, '');
    if (r.histories?.length) L.push(`Histories: ${r.histories.map((h) => `${h.name} ${h.games} finished games (${h.from} to ${h.to}), ${h.forecast} forecast`).join('; ')}.`, '');
    L.push('| Part | Games | 1X2 model / base | 1X2 gain (95%) | Brier model / base | Over 5.5 model / base | Over 5.5 gain (95%) | Draw predicted / actual | Over 5.5 predicted / actual |');
    L.push('| --- | ---: | --- | --- | --- | --- | --- | --- | --- |');
    for (const [name, s] of [['All', r.all], ...Object.entries(r.parts ?? {})]) {
      L.push(`| ${name} | ${s.n} | ${f3(s.ll1x2.model)} / ${f3(s.ll1x2.base)} | ${sgn(s.ll1x2.gain.mean)} (${sgn(s.ll1x2.gain.lo)} to ${sgn(s.ll1x2.gain.hi)}) | ${f4(s.brier.model)} / ${f4(s.brier.base)} | ${f3(s.over.model)} / ${f3(s.over.base)} | ${sgn(s.over.gain.mean)} (${sgn(s.over.gain.lo)} to ${sgn(s.over.gain.hi)}) | ${pc(s.draw.predicted)} / ${pc(s.draw.actual)} | ${pc(s.over.predicted)} / ${pc(s.over.actual)} |`);
    }
    L.push('', 'Model\u2019s favourite: predicted chance vs how often it won (all games):', '', '| Favourite chance | Games | Predicted | Won |', '| --- | ---: | --- | --- |');
    for (const b of r.all.favourite) if (b.n) L.push(`| ${pc(b.lo)}–${b.hi >= 1 ? '100%' : pc(b.hi)} | ${b.n} | ${pc(b.predicted)} | ${pc(b.actual)} |`);
    L.push('');
  }
  if (pooled) L.push('Caveats: one forecast per game; games are not fully independent (same teams, same season), so intervals are a little too narrow. No bookmaker prices are used: beating the baseline does not mean beating Betano.', '');
  return L.join('\n');
}

export function runBacktest(data, { leagues = EU_LEAGUES, log = console.log } = {}) {
  const results = [];
  const allRecs = [];
  for (const league of leagues) {
    const hs = loadHistories(data, league);
    const recs = [], histories = [], parts = {};
    for (const h of hs.filter((x) => x.games.length)) {
      const t0 = Date.now();
      const rs = walkForward(h.games);
      const day = (ms) => new Date(ms).toISOString().slice(0, 10);
      histories.push({ name: h.name, games: h.games.length, from: day(h.games[0].startMs), to: day(h.games.at(-1).startMs), forecast: rs.length });
      for (const s of [...new Set(rs.map((x) => x.season))].sort()) parts[`${s} (${h.name})`] = rs.filter((x) => x.season === s);
      recs.push(...rs);
      log(`${league} ${h.name}: ${h.games.length} games, ${rs.length} forecast (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    }
    if (!recs.length) { log(`${league}: no history`); continue; }
    allRecs.push(...recs);
    results.push({ league, histories, all: score(recs), parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, score(v)])) });
  }
  if (results.length > 1) results.push({ league: 'All European', histories: [], all: score(allRecs), parts: {} });
  return results;
}

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' } } });
  const results = runBacktest(values.data);
  const out = join(values.data, 'tracking', 'hockey');
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'backtest-europe.md'), report(results));
  writeFileSync(join(out, 'backtest-europe.json'), JSON.stringify(results.map(({ league, histories, all, parts }) => ({ league, histories, all, parts })), null, 1));
  for (const r of results) console.log(`${r.league}: ${r.all.n} games, 1X2 gain ${sgn(r.all.ll1x2.gain.mean)} → ${verdict(r.all.ll1x2.gain)}; over 5.5 → ${verdict(r.all.over.gain)}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch((e) => { console.error(e); process.exitCode = 1; });
