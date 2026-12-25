#!/usr/bin/env node
// NBA-72 (owner, 25 Dec 2026: "we need a model that predicts the outcome better, test thousands").
// Point-in-time feature table: one row per finished game, every feature computed only from games
// on EARLIER dates (ratings refitted each morning). Inputs: ESPN results and DraftKings lines
// (raw/ncaa/espn, espn-lines), SportsDataverse box scores (raw/ncaa/box, CC BY 4.0).
// Output: CSV for ncaa/learners.py. Non-D1 opponents pooled; a new season starts from last
// season's ratings shrunk halfway.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] ?? true]] : a), []));
const DATA = args.data || '.', OUT = args.out || 'features.csv';
const HCA = 3.0, LEAGUE3 = 0.34;
const SEASONS = { '2025-26': 2026, '2026-27': 2027 };
const box = {}, plays = {};
for (const [s, y] of Object.entries(SEASONS)) { box[s] = JSON.parse(fs.readFileSync(path.join(DATA, `raw/ncaa/box/team-${y}.json`))); plays[s] = JSON.parse(fs.readFileSync(path.join(DATA, `raw/ncaa/box/players-${y}.json`))); }
const num = s => (s === null || s === undefined ? null : Number(String(s).replace(/^[ou]/, '')));
const dec = am => (am === null || am === undefined || Number.isNaN(Number(am)) ? null : (am = Number(am), am > 0 ? 1 + am / 100 : 1 + 100 / -am));
function market(l) {
  if (!l?.pointSpread?.home || !l?.totalLine?.over) return null;
  const ps = l.pointSpread, tl = l.totalLine, p = (s, k) => s?.[k] ?? null;
  const side = k => ({ spread: num(p(ps.home[k], 'line')), home: dec(p(ps.home[k], 'odds')), away: dec(p(ps.away?.[k], 'odds')),
    total: num(p(tl.over[k], 'line')), over: dec(p(tl.over[k], 'odds')), under: dec(p(tl.under?.[k], 'odds')) });
  const m = { open: side('open'), close: side('close') };
  return Object.values(m.open).every(Number.isFinite) && Object.values(m.close).every(Number.isFinite) ? m : null;
}
const games = [];
for (const f of fs.readdirSync(path.join(DATA, 'raw/ncaa/espn')).filter(f => f.endsWith('.json')).sort()) {
  const day = JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/espn', f), 'utf8'));
  const lp = path.join(DATA, 'raw/ncaa/espn-lines', f);
  const lines = fs.existsSync(lp) ? JSON.parse(fs.readFileSync(lp, 'utf8')).games : {};
  for (const g of day.games) {
    if (!g.final || g.home.score === null || g.away.score === null || !g.home.id || !g.away.id) continue;
    const b = box[day.season]?.[g.id], pl = plays[day.season]?.[g.id] ?? {};
    const side = t => (t.conf === null ? 'nonD1' : t.id);
    games.push({ id: g.id, day: day.day, season: day.season, start: g.start, neutral: g.neutral ? 1 : 0, conf: g.conferenceGame ? 1 : 0,
      h: side(g.home), a: side(g.away), rawH: g.home.id, rawA: g.away.id, hs: g.home.score, as: g.away.score,
      bh: b?.[g.home.id] ?? null, ba: b?.[g.away.id] ?? null, ph: pl[g.home.id] ?? null, pa: pl[g.away.id] ?? null, m: market(lines[g.id] ?? null) });
  }
}
games.sort((x, y) => x.start.localeCompare(y.start));

// ---- per-game observations ----
const poss = s => s[1] - s[6] + s[8] + 0.475 * s[5];
const okBox = g => g.bh && g.ba && !g.bh.some(x => x === null) && !g.ba.some(x => x === null);
function effObs(g, luck) {
  if (!okBox(g)) return null;
  const p = (poss(g.bh) + poss(g.ba)) / 2; if (!(p > 40 && p < 110)) return null;
  const adj = s => (luck ? s[9] - 1.5 * (s[2] - LEAGUE3 * s[3]) : s[9]);
  return { p, effH: 100 * adj(g.bh) / p, effA: 100 * adj(g.ba) / p };
}
// four factors of one side's offence in a game: eFG, TOV per possession, ORB share, FT rate
function ff(s, o) { const p = poss(s); return [(s[0] + 0.5 * s[2]) / s[1], s[8] / p, s[6] / (s[6] + o[7]), s[4] / s[1]]; }

// ---- generic opponent-adjusted ridge: y = mu + O[team] + D[opp] (+ home shift for side) ----
function fitAdj(rows, K, lambda, state, homeShift) {   // rows: { t, u, home, neutral, y:[K], w }
  const teams = new Map();
  for (const r of rows) { for (const [x, role] of [[r.t, 'o'], [r.u, 'd']]) { if (!teams.has(x)) teams.set(x, { o: [], d: [] }); teams.get(x)[role].push(r); } }
  const O = state.O, D = state.D, mu = state.mu, P = state.prior;
  const g = (m, t, k) => m.get(t)?.[k] ?? 0;
  for (let sweep = 0; sweep < 5; sweep++) {
    for (let k = 0; k < K; k++) { let s = 0, sw = 0; for (const r of rows) { s += r.w * (r.y[k] - g(O, r.t, k) - g(D, r.u, k) - (r.neutral ? 0 : (r.home ? 1 : -1) * homeShift[k])); sw += r.w; } mu[k] = s / sw; }
    for (const [t, { o, d }] of teams) {
      const no = new Array(K), nd = new Array(K);
      for (let k = 0; k < K; k++) {
        let so = lambda * (P?.O.get(t)?.[k] ?? 0), wo = lambda, sd = lambda * (P?.D.get(t)?.[k] ?? 0), wd = lambda;
        for (const r of o) { so += r.w * (r.y[k] - mu[k] - g(D, r.u, k) - (r.neutral ? 0 : (r.home ? 1 : -1) * homeShift[k])); wo += r.w; }
        for (const r of d) { sd += r.w * (r.y[k] - mu[k] - g(O, r.t, k) - (r.neutral ? 0 : (r.home ? 1 : -1) * homeShift[k])); wd += r.w; }
        no[k] = so / wo; nd[k] = sd / wd;
      }
      O.set(t, no); D.set(t, nd);
    }
  }
}
const newState = (K, prev) => ({ O: new Map(prev ? [...prev.O].map(([t, v]) => [t, v.map(x => x / 2)]) : []), D: new Map(prev ? [...prev.D].map(([t, v]) => [t, v.map(x => x / 2)]) : []),
  mu: prev ? [...prev.mu] : new Array(K).fill(0), prior: prev ? { O: new Map([...prev.O].map(([t, v]) => [t, v.map(x => x / 2)])), D: new Map([...prev.D].map(([t, v]) => [t, v.map(x => x / 2)])) } : null });
const val = (st, m, t, k) => st[m].get(t)?.[k] ?? 0;

// Rating systems (each: build rows from past games, fit, then features for a game)
const SYSTEMS = [];
// scores: points for each side (K=1): margin/total from attack/defence on raw points
for (const hl of [null, 30]) SYSTEMS.push({ name: `pts_${hl ?? 'flat'}`, K: 1, lambda: 4, hl, home: [HCA / 2],
  rows: g => [{ t: g.h, u: g.a, home: 1, neutral: g.neutral, y: [g.hs] }, { t: g.a, u: g.h, home: 0, neutral: g.neutral, y: [g.as] }],
  feat: (st, g) => { const hp = st.mu[0] + val(st, 'O', g.h, 0) + val(st, 'D', g.a, 0) + (g.neutral ? 0 : HCA / 2), ap = st.mu[0] + val(st, 'O', g.a, 0) + val(st, 'D', g.h, 0) - (g.neutral ? 0 : HCA / 2); return { m: hp - ap, t: hp + ap }; } });
// efficiency per 100 possessions (K=2: efficiency, possessions) with and without 3-pt luck
for (const hl of [null, 60, 30]) for (const luck of [false, true]) SYSTEMS.push({ name: `eff_${hl ?? 'flat'}${luck ? '_luck' : ''}`, K: 2, lambda: 2, hl, home: [2.2, 0],
  rows: g => { const o = effObs(g, luck); if (!o) return []; return [{ t: g.h, u: g.a, home: 1, neutral: g.neutral, y: [o.effH, o.p] }, { t: g.a, u: g.h, home: 0, neutral: g.neutral, y: [o.effA, o.p] }]; },
  feat: (st, g) => {
    const eh = st.mu[0] + val(st, 'O', g.h, 0) + val(st, 'D', g.a, 0), ea = st.mu[0] + val(st, 'O', g.a, 0) + val(st, 'D', g.h, 0);
    const p = st.mu[1] + val(st, 'O', g.h, 1) + val(st, 'D', g.a, 1) + val(st, 'O', g.a, 1) + val(st, 'D', g.h, 1);   // tempo: both sides' contributions
    return { m: (eh - ea) * p / 100 + (g.neutral ? 0 : HCA), t: (eh + ea) * p / 100, eh, ea, p };
  } });
// four factors (K=4), recency half-life 60
SYSTEMS.push({ name: 'ff', K: 4, lambda: 5, hl: 60, home: [0, 0, 0, 0],
  rows: g => okBox(g) ? [{ t: g.h, u: g.a, home: 1, neutral: g.neutral, y: ff(g.bh, g.ba) }, { t: g.a, u: g.h, home: 0, neutral: g.neutral, y: ff(g.ba, g.bh) }] : [],
  feat: (st, g) => { const o = {}; const names = ['efg', 'tov', 'orb', 'ftr']; for (let k = 0; k < 4; k++) { o[`h_${names[k]}`] = st.mu[k] + val(st, 'O', g.h, k) + val(st, 'D', g.a, k); o[`a_${names[k]}`] = st.mu[k] + val(st, 'O', g.a, k) + val(st, 'D', g.h, k); } return o; } });

// online score ratings (Elo-like)
function onlineFeat(r, g) { const h = g.neutral ? 0 : HCA; const hp = r.mu + h / 2 + (r.o.get(g.h) ?? 0) + (r.d.get(g.a) ?? 0), ap = r.mu - h / 2 + (r.o.get(g.a) ?? 0) + (r.d.get(g.h) ?? 0); return { m: hp - ap, t: hp + ap }; }
function onlineStep(r, g, k) { const h = g.neutral ? 0 : HCA; const eh = g.hs - (r.mu + h / 2 + (r.o.get(g.h) ?? 0) + (r.d.get(g.a) ?? 0)), ea = g.as - (r.mu - h / 2 + (r.o.get(g.a) ?? 0) + (r.d.get(g.h) ?? 0));
  r.o.set(g.h, (r.o.get(g.h) ?? 0) + k * eh); r.d.set(g.a, (r.d.get(g.a) ?? 0) + k * eh); r.o.set(g.a, (r.o.get(g.a) ?? 0) + k * ea); r.d.set(g.h, (r.d.get(g.h) ?? 0) + k * ea); r.mu += 0.002 * (eh + ea); }

// availability / rest / games played
function teamLog() {
  const h = new Map();
  return {
    avail(t) { const x = h.get(t); if (!x || x.games.length < 3) return 1; const last5 = x.games.slice(-6, -1).length ? x.games.slice(-6, -1) : x.games.slice(-5);
      const avg = new Map(); for (const gm of last5) for (const [id, mn] of gm) avg.set(id, (avg.get(id) ?? 0) + mn / last5.length);
      const reg = [...avg].filter(([, v]) => v >= 20); if (!reg.length) return 1; const ids = new Set(x.games.at(-1).map(y => y[0])); const tot = reg.reduce((s, [, v]) => s + v, 0);
      return reg.filter(([id]) => ids.has(id)).reduce((s, [, v]) => s + v, 0) / tot; },
    rest(t, day) { const x = h.get(t); return x?.last ? Math.min(10, (Date.parse(day) - Date.parse(x.last)) / 86400000) : 10; },
    gp(t) { return h.get(t)?.n ?? 0; },
    add(t, day, list) { if (!h.has(t)) h.set(t, { games: [], last: null, n: 0 }); const x = h.get(t); x.last = day; x.n++; if (list) x.games.push(list.map(y => [y[0], y[1]])); },
  };
}

const rowsOut = [];
let prevStates = {}, prevOnline = null;
for (const season of Object.keys(SEASONS)) {
  const sg = games.filter(g => g.season === season);
  const states = Object.fromEntries(SYSTEMS.map(s => [s.name, newState(s.K, prevStates[s.name])]));
  const on = { o: new Map(prevOnline ? [...prevOnline.o].map(([k, v]) => [k, v / 2]) : []), d: new Map(prevOnline ? [...prevOnline.d].map(([k, v]) => [k, v / 2]) : []), mu: prevOnline?.mu ?? 70 };
  const log = teamLog();
  const days = [...new Set(sg.map(g => g.day))];
  const seasonStart = Date.parse(sg[0].day);
  let p0 = 0;
  for (const day of days) {
    while (p0 < sg.length && sg[p0].day < day) p0++;
    const today = sg.filter(g => g.day === day), t = Date.parse(day);
    if (p0 >= 50) for (const s of SYSTEMS) {
      const rows = []; for (const g of sg.slice(0, p0)) { const w = s.hl ? Math.pow(0.5, (t - Date.parse(g.day)) / 86400000 / s.hl) : 1; for (const r of s.rows(g)) rows.push({ ...r, w }); }
      if (rows.length) fitAdj(rows, s.K, s.lambda, states[s.name], s.home);
    }
    for (const g of today) {
      const row = { id: g.id, day, season, has_line: g.m ? 1 : 0, neutral: g.neutral, conf: g.conf, day_of_season: (t - seasonStart) / 86400000, gp_min: Math.min(log.gp(g.rawH), log.gp(g.rawA)),
        margin: g.hs - g.as, total: g.hs + g.as };
      const o = onlineFeat(on, g); row.online_m = o.m; row.online_t = o.t;
      for (const s of SYSTEMS) { const f = s.feat(states[s.name], g); for (const [k, v] of Object.entries(f)) row[`${s.name}_${k}`] = v; }
      row.avail_h = log.avail(g.rawH); row.avail_a = log.avail(g.rawA); row.rest_h = log.rest(g.rawH, day); row.rest_a = log.rest(g.rawA, day); row.gp_h = log.gp(g.rawH); row.gp_a = log.gp(g.rawA);
      if (g.m) Object.assign(row, { open_spread: g.m.open.spread, open_total: g.m.open.total, close_spread: g.m.close.spread, close_total: g.m.close.total,
        close_home: g.m.close.home, close_away: g.m.close.away, close_over: g.m.close.over, close_under: g.m.close.under,
        open_home: g.m.open.home, open_away: g.m.open.away, open_over: g.m.open.over, open_under: g.m.open.under });
      rowsOut.push(row);
    }
    for (const g of today) { onlineStep(on, g, 0.03); log.add(g.rawH, day, g.ph); log.add(g.rawA, day, g.pa); }
  }
  prevStates = states; prevOnline = on;
  process.stderr.write(`${season} done\n`);
}
const cols = [...new Set(rowsOut.flatMap(r => Object.keys(r)))];
fs.writeFileSync(OUT, [cols.join(','), ...rowsOut.map(r => cols.map(c => (r[c] === undefined || r[c] === null || Number.isNaN(r[c]) ? '' : typeof r[c] === 'number' ? +r[c].toFixed(5) : r[c])).join(','))].join('\n'));
console.log(`${rowsOut.length} rows, ${cols.length} columns -> ${OUT}`);
