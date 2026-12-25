#!/usr/bin/env node
// NBA-72 (owner, 25 Dec 2026: "find a model better than this, try a lot more combinations").
// RETROSPECTIVE walk-forward search over a grid FIXED HERE before the first run:
//   rating method   online (step 0.03 / 0.06 / 0.10) or season least squares (ridge 1 / 4 / 10,
//                   recency half-life none / 60 / 30 / 15 days)            -> 15
//   blowout cap     none, or each game's margin capped at 20 for the ratings -> 2
//   home court      2.5 / 3.0 / 3.5 points                                  -> 3
//   market mix      model weight vs the OPENING line: 100% / 75% / 50% / 25% -> 4
//   edge to bet     1 / 2 / 3 / 4 points                                     -> 4
// = 1,440 combinations per market (spread, total), each scored at the CLOSING line and price.
//
// Protection against picking luck (fixed before the run):
//   1. SELECT on 1 Dec 2025 - 31 Jan 2026: best ROI with at least 150 settled bets.
//   2. VALIDATE the selected combination ONCE on 1 Feb - 7 Apr 2026, never used to select.
//   3. 2026-27 (from 1 Dec) is reported too, labelled "seen before" (the first holdout used it).
//   Also reported: across all combinations, how well selection-period ROI predicts
//   validation ROI (near zero = the differences are luck), and the top 10's validation average.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] ?? true]] : a), []));
const DATA = args.data || '.';
const PERIODS = { select: ['2025-12-01', '2026-01-31'], validate: ['2026-02-01', '2026-04-07'], seen: ['2026-12-01', '2027-06-30'] };
const periodOf = d => Object.entries(PERIODS).find(([, [a, b]]) => d >= a && d <= b)?.[0] ?? null;

// ---- data (same reading and fixes as backtest.mjs) ----
const games = [];
for (const f of fs.readdirSync(path.join(DATA, 'raw/ncaa/espn')).filter(f => f.endsWith('.json')).sort()) {
  const day = JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/espn', f), 'utf8'));
  const lp = path.join(DATA, 'raw/ncaa/espn-lines', f);
  const lines = fs.existsSync(lp) ? JSON.parse(fs.readFileSync(lp, 'utf8')).games : {};
  for (const g of day.games) {
    if (!g.final || g.home.score === null || g.away.score === null || !g.home.id || !g.away.id) continue;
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
  const side = k => ({ spread: num(p(ps.home[k], 'line')), home: dec(p(ps.home[k], 'odds')), away: dec(p(ps.away?.[k], 'odds')),
    total: num(p(tl.over[k], 'line')), over: dec(p(tl.over[k], 'odds')), under: dec(p(tl.under?.[k], 'odds')) });
  const m = { open: side('open'), close: side('close') };
  const ok = x => Object.values(x).every(Number.isFinite);
  return ok(m.open) && ok(m.close) ? m : null;
}

// ---- rating variants ----
const RATING = [
  ...[0.03, 0.06, 0.10].map(k => ({ id: `online k${k}`, kind: 'online', k })),
  ...[1, 4, 10].flatMap(lambda => [null, 60, 30, 15].map(hl => ({ id: `season r${lambda} ${hl ? `hl${hl}` : 'flat'}`, kind: 'season', lambda, hl }))),
];
const CAPS = [null, 20], HCAS = [2.5, 3.0, 3.5], MIX = [1, 0.75, 0.5, 0.25], EDGES = [1, 2, 3, 4];

function capped(g, cap) {
  if (!cap) return g;
  const m = g.home.score - g.away.score;
  if (Math.abs(m) <= cap) return g;
  const t = g.home.score + g.away.score, cm = Math.sign(m) * cap;   // keep the total, cap the margin
  return { ...g, home: { ...g.home, score: (t + cm) / 2 }, away: { ...g.away, score: (t - cm) / 2 } };
}
class R { constructor(hca, prior) { this.off = new Map(prior?.off ?? []); this.def = new Map(prior?.def ?? []); this.mu = prior?.mu ?? 70; this.hca = hca; }
  o(t) { return this.off.get(t) ?? 0; } d(t) { return this.def.get(t) ?? 0; }
  predict(g) { const h = g.neutral ? 0 : this.hca; const hp = this.mu + h / 2 + this.o(g.home.id) + this.d(g.away.id), ap = this.mu - h / 2 + this.o(g.away.id) + this.d(g.home.id); return { margin: hp - ap, total: hp + ap }; }
  shrunk() { const f = x => [...x].map(([k, v]) => [k, v / 2]); return { off: f(this.off), def: f(this.def), mu: this.mu }; } }
function onlineStep(r, g, k) {
  const h = g.neutral ? 0 : r.hca;
  const eh = g.home.score - (r.mu + h / 2 + r.o(g.home.id) + r.d(g.away.id)), ea = g.away.score - (r.mu - h / 2 + r.o(g.away.id) + r.d(g.home.id));
  r.off.set(g.home.id, r.o(g.home.id) + k * eh); r.def.set(g.away.id, r.d(g.away.id) + k * eh);
  r.off.set(g.away.id, r.o(g.away.id) + k * ea); r.def.set(g.home.id, r.d(g.home.id) + k * ea); r.mu += 0.002 * (eh + ea);
}
function fit(r, rows, lambda, prior) {
  const teams = new Map();
  for (const x of rows) for (const t of [x.g.home.id, x.g.away.id]) { if (!teams.has(t)) teams.set(t, []); teams.get(t).push(x); }
  const po = t => prior?.off.get(t) ?? 0, pd = t => prior?.def.get(t) ?? 0;
  for (let sweep = 0; sweep < 6; sweep++) {
    let s = 0, sw = 0;
    for (const { g, w } of rows) { const h = g.neutral ? 0 : r.hca; s += w * (g.home.score - h / 2 - r.o(g.home.id) - r.d(g.away.id) + g.away.score + h / 2 - r.o(g.away.id) - r.d(g.home.id)); sw += 2 * w; }
    r.mu = s / sw;
    for (const [t, list] of teams) {
      let so = lambda * po(t), wo = lambda, sd = lambda * pd(t), wd = lambda;
      for (const { g, w } of list) {
        const home = g.home.id === t, h = g.neutral ? 0 : r.hca, opp = home ? g.away.id : g.home.id;
        so += w * ((home ? g.home.score : g.away.score) - r.mu - (home ? h / 2 : -h / 2) - r.d(opp)); wo += w;
        sd += w * ((home ? g.away.score : g.home.score) - r.mu - (home ? -h / 2 : h / 2) - r.o(opp)); wd += w;
      }
      r.off.set(t, so / wo); r.def.set(t, sd / wd);
    }
  }
}
// For every rating variant x cap x home court: the forecast for every scored game.
const scored = games.map((g, i) => ({ i, g, m: market(g.line), period: periodOf(g.day) })).filter(x => x.m && x.period);
const index = new Map(scored.map((x, j) => [x.g.id, j]));
const forecasts = [];   // { rating, cap, hca, margin: Float64Array, total: Float64Array }
const seasons = [...new Set(games.map(g => g.season))];
let done = 0;
for (const rv of RATING) for (const cap of CAPS) for (const hca of HCAS) {
  const margin = new Float64Array(scored.length), total = new Float64Array(scored.length);
  let prev = null;
  for (const season of seasons) {
    const sg = games.filter(g => g.season === season).map(g => capped(g, cap));
    const r = new R(hca, prev);
    const prior = prev ? { off: new Map(prev.off), def: new Map(prev.def) } : null;
    const days = [...new Set(sg.map(g => g.day))];
    let p0 = 0;
    for (const day of days) {
      while (p0 < sg.length && sg[p0].day < day) p0++;
      const today = sg.filter(g => g.day === day);
      if (rv.kind === 'season' && p0 >= 50) {
        const t = Date.parse(day);
        fit(r, sg.slice(0, p0).map(g => ({ g, w: rv.hl ? Math.pow(0.5, (t - Date.parse(g.day)) / 86400000 / rv.hl) : 1 })), rv.lambda, prior);
      }
      for (const g of today) { const j = index.get(g.id); if (j !== undefined) { const p = r.predict(g); margin[j] = p.margin; total[j] = p.total; } }
      if (rv.kind === 'online') for (const g of today) onlineStep(r, g, rv.k);
    }
    prev = r.shrunk();
  }
  forecasts.push({ rating: rv.id, cap, hca, margin, total });
  if (++done % 10 === 0) process.stderr.write(`${done}/${RATING.length * CAPS.length * HCAS.length} rating runs\n`);
}

// ---- betting at the close ----
function evaluate(f, mix, edge, kind) {
  const by = { select: [0, 0, 0], validate: [0, 0, 0], seen: [0, 0, 0] };   // settled, won, profit
  for (let j = 0; j < scored.length; j++) {
    const { g, m, period } = scored[j], C = m.close;
    const res = kind === 'spread' ? g.home.score - g.away.score : g.home.score + g.away.score;
    let won, price;
    if (kind === 'spread') {
      const p = mix * f.margin[j] + (1 - mix) * -m.open.spread, diff = p - -C.spread;
      if (Math.abs(diff) < edge) continue;
      const cover = res + C.spread; if (cover === 0) continue;
      won = diff > 0 ? cover > 0 : cover < 0; price = diff > 0 ? C.home : C.away;
    } else {
      const p = mix * f.total[j] + (1 - mix) * m.open.total, diff = p - C.total;
      if (Math.abs(diff) < edge) continue;
      const d = res - C.total; if (d === 0) continue;
      won = diff > 0 ? d > 0 : d < 0; price = diff > 0 ? C.over : C.under;
    }
    const b = by[period]; b[0]++; if (won) b[1]++; b[2] += won ? price - 1 : -1;
  }
  const s = ([n, w, pf]) => ({ bets: n, won: w, roi: n ? pf / n : null, se: n ? Math.sqrt(1 / n) * 0.95 : null });
  return { select: s(by.select), validate: s(by.validate), seen: s(by.seen) };
}
const report = {};
for (const kind of ['spread', 'total']) {
  const all = [];
  for (const f of forecasts) for (const mix of MIX) for (const edge of EDGES) all.push({ rating: f.rating, cap: f.cap, hca: f.hca, mix, edge, ...evaluate(f, mix, edge, kind) });
  const eligible = all.filter(x => x.select.bets >= 150).sort((a, b) => b.select.roi - a.select.roi);
  const pairs = all.filter(x => x.select.bets >= 150 && x.validate.bets >= 100);
  const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
  const xs = pairs.map(x => x.select.roi), ys = pairs.map(x => x.validate.roi), mx = mean(xs), my = mean(ys);
  const corr = pairs.reduce((s, _, i) => s + (xs[i] - mx) * (ys[i] - my), 0) / Math.sqrt(xs.reduce((s, x) => s + (x - mx) ** 2, 0) * ys.reduce((s, y) => s + (y - my) ** 2, 0));
  report[kind] = { combinations: all.length, eligible: eligible.length, best: eligible[0], top10: eligible.slice(0, 10),
    top10Validate: mean(eligible.slice(0, 10).map(x => x.validate.roi)), allValidate: mean(ys), positiveSelect: eligible.filter(x => x.select.roi > 0).length,
    positiveValidate: pairs.filter(x => x.validate.roi > 0).length, corr };
}

const sg = x => (x === null || x === undefined ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`);
const rng = s => (s.roi === null ? '–' : `${sg(s.roi - 1.96 * s.se)} to ${sg(s.roi + 1.96 * s.se)}`);
const desc = x => `${x.rating}, cap ${x.cap ?? 'none'}, home ${x.hca}, model ${Math.round(x.mix * 100)}% / open line ${Math.round((1 - x.mix) * 100)}%, edge ${x.edge}`;
const md = [`# NCAA men's basketball: model search (NBA-72)`, '', 'Retrospective walk-forward, DraftKings closing lines and prices from ESPN. Grid, periods and the selection rule were fixed in `ncaa/search.mjs` before the run.', ''];
for (const kind of ['spread', 'total']) {
  const r = report[kind], b = r.best;
  md.push(`## ${kind === 'spread' ? 'Handicap (spread)' : 'Total points'}`, '',
    `${r.combinations} combinations, ${r.eligible} with 150+ bets in the selection period; ${r.positiveSelect} of them positive there.`, '',
    `**Selected:** ${desc(b)}`, '',
    '| Period | Bets | Won | Win rate | ROI | 95% range |', '| --- | ---: | ---: | ---: | ---: | --- |',
    ...['select', 'validate', 'seen'].map(p => `| ${{ select: 'Selection (Dec–Jan 2025-26)', validate: 'Validation (Feb–Apr 2026), never used to select', seen: '2026-27 from 1 Dec (seen before)' }[p]} | ${b[p].bets} | ${b[p].won} | ${b[p].bets ? (100 * b[p].won / b[p].bets).toFixed(1) + '%' : '–'} | ${sg(b[p].roi)} | ${rng(b[p])} |`), '',
    `Top 10 of the selection period: average validation ROI ${sg(r.top10Validate)} (all combinations: ${sg(r.allValidate)}; ${r.positiveValidate} of ${r.eligible} positive in validation).`,
    `Does selection-period ROI predict validation ROI? Correlation ${r.corr.toFixed(2)} (near 0 = the differences between combinations are luck).`, '',
    '| Top 10 (selection order) | Selection ROI | Validation ROI |', '| --- | ---: | ---: |', ...r.top10.map(x => `| ${desc(x)} | ${sg(x.select.roi)} (${x.select.bets}) | ${sg(x.validate.roi)} (${x.validate.bets}) |`), '');
}
fs.writeFileSync(path.join(DATA, 'tracking/ncaa/search.md'), md.join('\n'));
fs.writeFileSync(path.join(DATA, 'tracking/ncaa/search.json'), JSON.stringify(report, null, 1));
console.log(md.join('\n'));
