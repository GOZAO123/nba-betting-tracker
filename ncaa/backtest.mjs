#!/usr/bin/env node
// NBA-72: NCAA men's basketball model comparison (owner, 25 Dec 2026: "create a couple of
// models and see which one does best"). RETROSPECTIVE walk-forward: each game is forecast
// only from games on earlier dates. Models and settings are fixed in this file before the
// first run; nothing is tuned on the results.
//
// Market: DraftKings lines kept on ESPN's game summaries (open and close, with prices).
// Development season: 2025-26 from 1 Dec 2025 (November only warms the ratings up).
// Holdout: 2026-27 from 1 Dec 2026, used once, for the development winner only (--holdout).
//
// Models (each gives home margin and total points):
//   A  Online ratings: every team has an attack and a defence number, nudged after each game.
//   B  Season ratings: least squares on all of this season's games so far, equal weight.
//   C  Season ratings, recent games count more (half-life 30 days).
//   D  C mixed 50/50 with the opening line (like the NBA's best-v2 mix).
// Home court: fixed at 3.0 points (the commonly published college figure); 0 at neutral sites.
// It was estimated at first, but the ratings' shrinkage pushed it up (home sides +2.2 points
// too strong against the results on the first run), so it is fixed instead of learned.
// A new season starts from last season's ratings shrunk halfway to zero (when there is one).
//
// Bets (fixed): spread and total, side chosen where the model differs from the line by at least
// EDGE points. Scored two ways: (1) at the CLOSING line and price (the hard test: beating the
// close), (2) at the OPENING line and price, plus whether the close moved towards the pick.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] ?? true]] : a), []));
const DATA = args.data || '.';
const HOLDOUT = !!args.holdout;
const EDGE = 2;                        // points, spread and total
const LAMBDA = 4;                      // ridge strength, in games
const HALF_LIFE = 30;                  // days, model C
const K = 0.06;                        // online step, model A
const HCA = 3.0;                       // home court, points
const EVAL_FROM = { '2025-26': '2025-12-01', '2026-27': '2026-12-01' };

const readDir = d => fs.existsSync(d) ? fs.readdirSync(d).filter(f => f.endsWith('.json')).sort() : [];
const games = [];
for (const f of readDir(path.join(DATA, 'raw/ncaa/espn'))) {
  const day = JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/espn', f), 'utf8'));
  const lp = path.join(DATA, 'raw/ncaa/espn-lines', f);
  const lines = fs.existsSync(lp) ? JSON.parse(fs.readFileSync(lp, 'utf8')).games : {};
  for (const g of day.games) {
    if (!g.final || g.home.score === null || g.away.score === null || !g.home.id || !g.away.id) continue;
    // Non-Division I opponents (no conference id on ESPN) play D-I teams once or twice a season:
    // too few games to rate, so they are pooled as one team. Without this their weakness was
    // counted as home court (found on the first run: home sides +7.7 points too strong).
    const side = t => (t.conf === null ? { ...t, id: 'nonD1' } : t);
    games.push({ ...g, home: side(g.home), away: side(g.away), day: day.day, season: day.season, line: lines[g.id] ?? null });
  }
}
games.sort((a, b) => a.start.localeCompare(b.start));

const num = s => (s === null || s === undefined ? null : Number(String(s).replace(/^[ou]/, '')));
const dec = am => (am === null || am === undefined || Number.isNaN(Number(am)) ? null : (am = Number(am), am > 0 ? 1 + am / 100 : 1 + 100 / -am));
function market(l) {
  if (!l?.pointSpread?.home || !l?.totalLine?.over) return null;
  const ps = l.pointSpread, tl = l.totalLine, p = (s, k) => s?.[k] ?? null;
  const m = {
    open: { spread: num(p(ps.home.open, 'line')), home: dec(p(ps.home.open, 'odds')), away: dec(p(ps.away?.open, 'odds')),
      total: num(p(tl.over.open, 'line')), over: dec(p(tl.over.open, 'odds')), under: dec(p(tl.under?.open, 'odds')) },
    close: { spread: num(p(ps.home.close, 'line')), home: dec(p(ps.home.close, 'odds')), away: dec(p(ps.away?.close, 'odds')),
      total: num(p(tl.over.close, 'line')), over: dec(p(tl.over.close, 'odds')), under: dec(p(tl.under?.close, 'odds')) },
  };
  const ok = x => [x.spread, x.home, x.away, x.total, x.over, x.under].every(Number.isFinite);
  return ok(m.open) && ok(m.close) ? m : null;
}

// --- rating models -------------------------------------------------------------------------
class Ratings {   // off[t], def[t] (points added for / allowed), mu (average points), hca
  constructor(prior = null) { this.off = new Map(prior?.off ?? []); this.def = new Map(prior?.def ?? []); this.mu = prior?.mu ?? 70; this.hca = HCA; }
  o(t) { return this.off.get(t) ?? 0; } d(t) { return this.def.get(t) ?? 0; }
  predict(g) {
    const h = g.neutral ? 0 : this.hca;
    const hp = this.mu + h / 2 + this.o(g.home.id) + this.d(g.away.id), ap = this.mu - h / 2 + this.o(g.away.id) + this.d(g.home.id);
    return { margin: hp - ap, total: hp + ap };
  }
  shrunk() { const f = x => [...x].map(([k, v]) => [k, v / 2]); return { off: f(this.off), def: f(this.def), mu: this.mu, hca: this.hca }; }
}
function online(r, g) {   // model A
  const h = g.neutral ? 0 : r.hca;
  const eh = g.home.score - (r.mu + h / 2 + r.o(g.home.id) + r.d(g.away.id));
  const ea = g.away.score - (r.mu - h / 2 + r.o(g.away.id) + r.d(g.home.id));
  r.off.set(g.home.id, r.o(g.home.id) + K * eh); r.def.set(g.away.id, r.d(g.away.id) + K * eh);
  r.off.set(g.away.id, r.o(g.away.id) + K * ea); r.def.set(g.home.id, r.d(g.home.id) + K * ea);
  r.mu += 0.002 * (eh + ea);
}
// Weighted ridge least squares by coordinate descent, warm-started from the previous day.
function fit(r, past, weight, prior) {
  const rows = past.map(g => ({ g, w: weight(g) }));
  const teams = new Set(rows.flatMap(x => [x.g.home.id, x.g.away.id]));
  const p = prior ?? { off: new Map(), def: new Map() };
  const po = t => p.off.get?.(t) ?? 0, pd = t => p.def.get?.(t) ?? 0;
  const byTeam = new Map([...teams].map(t => [t, []]));
  for (const x of rows) { byTeam.get(x.g.home.id).push(x); byTeam.get(x.g.away.id).push(x); }
  for (let sweep = 0; sweep < 6; sweep++) {
    let sw = 0, s = 0, sh = 0, swh = 0;   // mu and hca
    for (const { g, w } of rows) {
      const h = g.neutral ? 0 : r.hca;
      s += w * (g.home.score - h / 2 - r.o(g.home.id) - r.d(g.away.id)) + w * (g.away.score + h / 2 - r.o(g.away.id) - r.d(g.home.id)); sw += 2 * w;
      if (!g.neutral) { sh += w * ((g.home.score - r.o(g.home.id) - r.d(g.away.id)) - (g.away.score - r.o(g.away.id) - r.d(g.home.id)) - 0); swh += w; }
    }
    r.mu = s / sw;
    for (const t of teams) {
      let so = LAMBDA * po(t), wo = LAMBDA, sd = LAMBDA * pd(t), wd = LAMBDA;
      for (const { g, w } of byTeam.get(t)) {
        const home = g.home.id === t, h = g.neutral ? 0 : r.hca, opp = home ? g.away.id : g.home.id;
        const pts = home ? g.home.score : g.away.score, allowed = home ? g.away.score : g.home.score;
        so += w * (pts - r.mu - (home ? h / 2 : -h / 2) - r.d(opp)); wo += w;
        sd += w * (allowed - r.mu - (home ? -h / 2 : h / 2) - r.o(opp)); wd += w;
      }
      r.off.set(t, so / wo); r.def.set(t, sd / wd);
    }
  }
}

// --- walk-forward --------------------------------------------------------------------------
const seasons = [...new Set(games.map(g => g.season))];
const models = ['A', 'B', 'C', 'D'];
const out = Object.fromEntries(models.map(m => [m, []]));
let prev = { A: null, B: null, C: null };
for (const season of seasons) {
  const sg = games.filter(g => g.season === season);
  const A = new Ratings(prev.A), B = new Ratings(prev.B), C = new Ratings(prev.C);
  const priorB = prev.B ? { off: new Map(prev.B.off), def: new Map(prev.B.def) } : null;
  const priorC = prev.C ? { off: new Map(prev.C.off), def: new Map(prev.C.def) } : null;
  const days = [...new Set(sg.map(g => g.day))];
  for (const day of days) {
    const today = sg.filter(g => g.day === day), past = sg.filter(g => g.day < day);
    if (past.length >= 50) {
      const t = Date.parse(day);
      fit(B, past, () => 1, priorB);
      fit(C, past, g => Math.pow(0.5, (t - Date.parse(g.day)) / 86400000 / HALF_LIFE), priorC);
    }
    const evaluating = day >= EVAL_FROM[season] && (season === '2026-27') === HOLDOUT;
    for (const g of today) {
      const m = market(g.line);
      if (evaluating && m) {
        const pa = A.predict(g), pb = B.predict(g), pc = C.predict(g);
        const pd = { margin: (pc.margin + -m.open.spread) / 2, total: (pc.total + m.open.total) / 2 };
        const res = { margin: g.home.score - g.away.score, total: g.home.score + g.away.score };
        for (const [k, p] of [['A', pa], ['B', pb], ['C', pc], ['D', pd]]) out[k].push({ g, m, p, res });
      }
    }
    for (const g of today) online(A, g);
  }
  prev = { A: A.shrunk(), B: B.shrunk(), C: C.shrunk() };
}

// --- scoring -------------------------------------------------------------------------------
// Home spread line s (home -s favoured when s < 0): home covers if margin + s > 0.
function bets(rows, at, kind) {
  const list = [];
  for (const { m, p, res } of rows) {
    const L = m[at];
    if (kind === 'spread') {
      const fair = -L.spread, diff = p.margin - fair;   // model margin vs the line's implied margin
      if (Math.abs(diff) < EDGE) continue;
      const home = diff > 0, cover = res.margin + L.spread;
      const won = cover === 0 ? null : home ? cover > 0 : cover < 0;
      const price = home ? L.home : L.away;
      const moved = at === 'open' ? (home ? -(m.close.spread - m.open.spread) : (m.close.spread - m.open.spread)) : null;   // + = close moved our way
      list.push({ won, price, moved });
    } else {
      const diff = p.total - L.total;
      if (Math.abs(diff) < EDGE) continue;
      const over = diff > 0, d = res.total - L.total;
      const won = d === 0 ? null : over ? d > 0 : d < 0;
      const price = over ? L.over : L.under;
      const moved = at === 'open' ? (over ? m.close.total - m.open.total : m.open.total - m.close.total) : null;
      list.push({ won, price, moved });
    }
  }
  return list;
}
function sum(list) {
  const settled = list.filter(b => b.won !== null), n = settled.length;
  const pf = settled.reduce((s, b) => s + (b.won ? b.price - 1 : -1), 0);
  const w = settled.filter(b => b.won).length;
  const mv = list.filter(b => b.moved !== null);
  return { bets: list.length, settled: n, won: w, winRate: n ? w / n : null, profit: pf, roi: n ? pf / n : null,
    se: n ? Math.sqrt(settled.reduce((s, b) => s + ((b.won ? b.price - 1 : -1) - pf / n) ** 2, 0) / n / n) : null,
    movedOurWay: mv.length ? mv.filter(b => b.moved > 0).length / mv.length : null, movedAgainst: mv.length ? mv.filter(b => b.moved < 0).length / mv.length : null,
    avgMove: mv.length ? mv.reduce((s, b) => s + b.moved, 0) / mv.length : null };
}
const mae = (rows, f) => rows.reduce((s, r) => s + Math.abs(f(r)), 0) / rows.length;
const report = { holdout: HOLDOUT, edge: EDGE, games: out.A.length, models: {} };
for (const k of models) {
  const rows = out[k];
  report.models[k] = {
    maeMargin: mae(rows, r => r.p.margin - r.res.margin), maeTotal: mae(rows, r => r.p.total - r.res.total),
    spreadClose: sum(bets(rows, 'close', 'spread')), totalClose: sum(bets(rows, 'close', 'total')),
    spreadOpen: sum(bets(rows, 'open', 'spread')), totalOpen: sum(bets(rows, 'open', 'total')),
  };
}
report.market = { maeMarginClose: mae(out.A, r => -r.m.close.spread - r.res.margin), maeTotalClose: mae(out.A, r => r.m.close.total - r.res.total),
  maeMarginOpen: mae(out.A, r => -r.m.open.spread - r.res.margin), maeTotalOpen: mae(out.A, r => r.m.open.total - r.res.total) };

const pct = x => (x === null ? '–' : `${(x * 100).toFixed(1)}%`), sg = x => (x === null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`);
const ci = s => (s.roi === null ? '–' : `${sg(s.roi - 1.96 * s.se)} to ${sg(s.roi + 1.96 * s.se)}`);
const NAMES = { A: 'A · online ratings', B: 'B · season ratings', C: 'C · season ratings, recent weighted', D: 'D · C + 50% opening line' };
const md = [`# NCAA men's basketball: model comparison (NBA-72, ${HOLDOUT ? 'HOLDOUT 2026-27' : 'development 2025-26'})`, '',
  `Retrospective walk-forward: each game forecast only from earlier dates. Market: DraftKings lines kept by ESPN. ${report.games} games with full open and close lines, from ${HOLDOUT ? EVAL_FROM['2026-27'] : EVAL_FROM['2025-26']}. A bet is taken when the model differs from the line by ${EDGE}+ points; prices are DraftKings' own (about −110).`, '',
  '## How close the forecasts are (average miss, points)', '',
  '| | Margin | Total |', '| --- | ---: | ---: |',
  `| Closing line | ${report.market.maeMarginClose.toFixed(2)} | ${report.market.maeTotalClose.toFixed(2)} |`,
  `| Opening line | ${report.market.maeMarginOpen.toFixed(2)} | ${report.market.maeTotalOpen.toFixed(2)} |`,
  ...models.map(k => `| ${NAMES[k]} | ${report.models[k].maeMargin.toFixed(2)} | ${report.models[k].maeTotal.toFixed(2)} |`), '',
  '## Betting at the closing line (the hard test)', '',
  '| Model | Market | Bets | Won | Win rate | ROI | 95% range |', '| --- | --- | ---: | ---: | ---: | ---: | --- |',
  ...models.flatMap(k => [['Spread', 'spreadClose'], ['Total', 'totalClose']].map(([n, f]) => { const s = report.models[k][f]; return `| ${NAMES[k]} | ${n} | ${s.settled} | ${s.won} | ${pct(s.winRate)} | ${sg(s.roi)} | ${ci(s)} |`; })), '',
  '## Betting at the opening line, and where the line went', '',
  '| Model | Market | Bets | Win rate | ROI | 95% range | Close moved our way | Against | Average move (pts) |', '| --- | --- | ---: | ---: | ---: | --- | ---: | ---: | ---: |',
  ...models.flatMap(k => [['Spread', 'spreadOpen'], ['Total', 'totalOpen']].map(([n, f]) => { const s = report.models[k][f]; return `| ${NAMES[k]} | ${n} | ${s.settled} | ${pct(s.winRate)} | ${sg(s.roi)} | ${ci(s)} | ${pct(s.movedOurWay)} | ${pct(s.movedAgainst)} | ${s.avgMove === null ? '–' : (s.avgMove >= 0 ? '+' : '') + s.avgMove.toFixed(2)} |`; })), '',
  'At about −110 a bet needs 52.4% to break even. A model only has an edge if its range is clearly above 0, and lines moving its way at the close is the earliest honest sign.', ''];
fs.mkdirSync(path.join(DATA, 'tracking/ncaa'), { recursive: true });
const name = HOLDOUT ? 'backtest-holdout' : 'backtest';
fs.writeFileSync(path.join(DATA, `tracking/ncaa/${name}.md`), md.join('\n'));
fs.writeFileSync(path.join(DATA, `tracking/ncaa/${name}.json`), JSON.stringify(report, null, 1));
console.log(md.join('\n'));
