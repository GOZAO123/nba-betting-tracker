#!/usr/bin/env node
// NBA-72 (owner, 25 Dec 2026): retest with possession data (box scores from SportsDataverse
// hoopR-mbb-data, ESPN data, CC BY 4.0). RETROSPECTIVE walk-forward search, grid FIXED HERE:
//   ratings      per team: offensive and defensive points per 100 possessions and tempo,
//                least squares with ridge 2 / 5 and recency half-life none / 60 / 30 days  -> 6
//   3-pt luck    off, or each game's 3-point makes pulled halfway to 34% of attempts      -> 2
//                (3-point percentage is mostly noise game to game)
//   availability off, or a margin adjustment for the share of a team's regular minutes
//                (players averaging 20+ min in its previous 5 games) that played its last
//                game; the size is fitted only on earlier games                          -> 2
//   market mix   model 100 / 75 / 50 / 25% with the opening line                          -> 4
//   edge         1 / 2 / 3 / 4 points                                                     -> 4
// = 384 combinations per market. Home court 3.0 points. Non-D1 opponents pooled.
// Same protection as search.mjs: SELECT on 1 Dec 2025 - 31 Jan 2026 (150+ bets), VALIDATE
// once on 1 Feb - 7 Apr 2026; 2026-27 from 1 Dec shown as "seen before". Closing line and price.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] ?? true]] : a), []));
const DATA = args.data || '.';
const PERIODS = { select: ['2025-12-01', '2026-01-31'], validate: ['2026-02-01', '2026-04-07'], seen: ['2026-12-01', '2027-06-30'] };
const periodOf = d => Object.entries(PERIODS).find(([, [a, b]]) => d >= a && d <= b)?.[0] ?? null;
const HCA = 3.0, LEAGUE3 = 0.34;

const box = { '2025-26': JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/box/team-2026.json'))), '2026-27': JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/box/team-2027.json'))) };
const plays = { '2025-26': JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/box/players-2026.json'))), '2026-27': JSON.parse(fs.readFileSync(path.join(DATA, 'raw/ncaa/box/players-2027.json'))) };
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
    const b = box[day.season]?.[g.id], bh = b?.[g.home.id], ba = b?.[g.away.id];
    const side = t => (t.conf === null ? 'nonD1' : t.id);
    const pl = plays[day.season]?.[g.id] ?? {};
    games.push({ id: g.id, day: day.day, season: day.season, start: g.start, neutral: g.neutral, h: side(g.home), a: side(g.away),
      rawH: g.home.id, rawA: g.away.id, hs: g.home.score, as: g.away.score, bh, ba, ph: pl[g.home.id] ?? null, pa: pl[g.away.id] ?? null,
      m: market(lines[g.id] ?? null), period: periodOf(day.day) });
  }
}
games.sort((x, y) => x.start.localeCompare(y.start));

// Possessions (both teams averaged) and points, optionally 3-point-luck adjusted.
const poss = s => s[1] - s[6] + s[8] + 0.475 * s[5];
function obs(g, luck) {
  if (!g.bh || !g.ba || g.bh.some(x => x === null) || g.ba.some(x => x === null)) return null;
  const p = (poss(g.bh) + poss(g.ba)) / 2;
  if (!(p > 40 && p < 110)) return null;
  const adj = s => (luck ? s[9] - 3 * 0.5 * (s[2] - LEAGUE3 * s[3]) : s[9]);
  return { p, effH: 100 * adj(g.bh) / p, effA: 100 * adj(g.ba) / p };
}
// Availability: share of regular minutes (20+ avg over the team's previous 5 games) that played its last game.
function availabilityTracker() {
  const hist = new Map();   // team -> [ [ [id, min], ... ] per game ]
  return {
    value(team) {
      const h = hist.get(team); if (!h || h.length < 3) return 1;
      const last5 = h.slice(-6, -1).length ? h.slice(-6, -1) : h.slice(-5);
      const avg = new Map(); for (const gm of last5) for (const [id, mn] of gm) avg.set(id, (avg.get(id) ?? 0) + mn / last5.length);
      const regular = [...avg].filter(([, v]) => v >= 20); if (!regular.length) return 1;
      const lastIds = new Set(h.at(-1).map(x => x[0]));
      const tot = regular.reduce((s, [, v]) => s + v, 0);
      return regular.filter(([id]) => lastIds.has(id)).reduce((s, [, v]) => s + v, 0) / tot;
    },
    add(team, list) { if (!list) return; if (!hist.has(team)) hist.set(team, []); hist.get(team).push(list.map(x => [x[0], x[1]])); },
  };
}

class Eff {   // off/def per 100 possessions, tempo
  constructor(prior) { this.o = new Map(prior?.o ?? []); this.d = new Map(prior?.d ?? []); this.t = new Map(prior?.t ?? []); this.mu = prior?.mu ?? 103; this.mt = prior?.mt ?? 68; }
  g(m, k) { return m.get(k) ?? 0; }
  predict(g) {
    const p = this.mt + this.g(this.t, g.h) + this.g(this.t, g.a);
    const eh = this.mu + this.g(this.o, g.h) + this.g(this.d, g.a), ea = this.mu + this.g(this.o, g.a) + this.g(this.d, g.h);
    const h = g.neutral ? 0 : HCA;
    return { margin: (eh - ea) * p / 100 + h, total: (eh + ea) * p / 100 };
  }
  shrunk() { const f = x => [...x].map(([k, v]) => [k, v / 2]); return { o: f(this.o), d: f(this.d), t: f(this.t), mu: this.mu, mt: this.mt }; }
}
function fit(r, rows, lambda, prior) {
  const teams = new Map();
  for (const x of rows) for (const t of [x.g.h, x.g.a]) { if (!teams.has(t)) teams.set(t, []); teams.get(t).push(x); }
  const pr = (m, t) => prior?.[m]?.get(t) ?? 0;
  for (let sweep = 0; sweep < 6; sweep++) {
    let s = 0, st = 0, sw = 0;
    for (const { g, o, w } of rows) {
      s += w * (o.effH - r.g(r.o, g.h) - r.g(r.d, g.a) + o.effA - r.g(r.o, g.a) - r.g(r.d, g.h)); st += w * (o.p - r.g(r.t, g.h) - r.g(r.t, g.a)); sw += w;
    }
    r.mu = s / (2 * sw); r.mt = st / sw;
    for (const [t, list] of teams) {
      let so = lambda * pr('o', t), sd = lambda * pr('d', t), stt = lambda * pr('t', t), ww = lambda;
      for (const { g, o, w } of list) {
        const home = g.h === t, opp = home ? g.a : g.h;
        // home-court in efficiency terms: half of HCA points per side, per 100 possessions
        const hc = g.neutral ? 0 : (HCA / 2) * 100 / o.p;
        so += w * ((home ? o.effH - hc : o.effA + hc) - r.mu - r.g(r.d, opp));
        sd += w * ((home ? o.effA + hc : o.effH - hc) - r.mu - r.g(r.o, opp));
        stt += w * (o.p - r.mt - r.g(r.t, opp)); ww += w;
      }
      r.o.set(t, so / ww); r.d.set(t, sd / ww); r.t.set(t, stt / ww);
    }
  }
}

const scored = games.map((g, j) => ({ g, j })).filter(x => x.g.m && x.g.period);
const pos = new Map(scored.map((x, k) => [x.g.id, k]));
const seasons = ['2025-26', '2026-27'];
const VARIANTS = [];
for (const lambda of [2, 5]) for (const hl of [null, 60, 30]) for (const luck of [false, true]) for (const avail of [false, true]) VARIANTS.push({ lambda, hl, luck, avail });
const forecasts = [];
for (const v of VARIANTS) {
  const margin = new Float64Array(scored.length), total = new Float64Array(scored.length);
  let prev = null;
  for (const season of seasons) {
    const sg = games.filter(g => g.season === season);
    const r = new Eff(prev), prior = prev ? { o: new Map(prev.o), d: new Map(prev.d), t: new Map(prev.t) } : null;
    const av = availabilityTracker();
    const resid = [];   // [availability difference, margin residual] of earlier games, for the adjustment size
    let beta = 0;
    const days = [...new Set(sg.map(g => g.day))];
    let p0 = 0;
    for (const day of days) {
      while (p0 < sg.length && sg[p0].day < day) p0++;
      if (p0 >= 50) {
        const t = Date.parse(day);
        const rows = []; for (const g of sg.slice(0, p0)) { const o = obs(g, v.luck); if (o) rows.push({ g, o, w: v.hl ? Math.pow(0.5, (t - Date.parse(g.day)) / 86400000 / v.hl) : 1 }); }
        fit(r, rows, v.lambda, prior);
        if (v.avail && resid.length > 200) { let sxy = 0, sxx = 0; for (const [x, y] of resid) { sxy += x * y; sxx += x * x; } beta = Math.max(0, Math.min(20, sxx ? sxy / sxx : 0)); }
      }
      const today = sg.filter(g => g.day === day);
      for (const g of today) {
        const p = r.predict(g);
        const dA = av.value(g.rawH) - av.value(g.rawA);
        const mAdj = v.avail ? p.margin + beta * dA : p.margin;
        if (p0 >= 50) resid.push([dA, (g.hs - g.as) - p.margin]);
        const k = pos.get(g.id); if (k !== undefined) { margin[k] = mAdj; total[k] = p.total; }
      }
      for (const g of today) { av.add(g.rawH, g.ph); av.add(g.rawA, g.pa); }
    }
    prev = r.shrunk();
  }
  forecasts.push({ ...v, margin, total, id: `eff r${v.lambda} ${v.hl ? 'hl' + v.hl : 'flat'}${v.luck ? ', 3pt luck adj' : ''}${v.avail ? ', availability' : ''}` });
  process.stderr.write('.');
}

function evaluate(f, mix, edge, kind) {
  const by = { select: [0, 0, 0], validate: [0, 0, 0], seen: [0, 0, 0] };
  for (let k = 0; k < scored.length; k++) {
    const { g } = scored[k], m = g.m, C = m.close;
    let won, price;
    if (kind === 'spread') {
      const p = mix * f.margin[k] + (1 - mix) * -m.open.spread, diff = p - -C.spread;
      if (Math.abs(diff) < edge) continue;
      const cover = (g.hs - g.as) + C.spread; if (cover === 0) continue;
      won = diff > 0 ? cover > 0 : cover < 0; price = diff > 0 ? C.home : C.away;
    } else {
      const p = mix * f.total[k] + (1 - mix) * m.open.total, diff = p - C.total;
      if (Math.abs(diff) < edge) continue;
      const d = (g.hs + g.as) - C.total; if (d === 0) continue;
      won = diff > 0 ? d > 0 : d < 0; price = diff > 0 ? C.over : C.under;
    }
    const b = by[g.period]; b[0]++; if (won) b[1]++; b[2] += won ? price - 1 : -1;
  }
  const s = ([n, w, pf]) => ({ bets: n, won: w, roi: n ? pf / n : null, se: n ? 0.95 / Math.sqrt(n) : null });
  return { select: s(by.select), validate: s(by.validate), seen: s(by.seen) };
}
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;
const report = {};
for (const kind of ['spread', 'total']) {
  const all = [];
  for (const f of forecasts) for (const mix of [1, 0.75, 0.5, 0.25]) for (const edge of [1, 2, 3, 4]) all.push({ model: f.id, mix, edge, ...evaluate(f, mix, edge, kind) });
  const eligible = all.filter(x => x.select.bets >= 150).sort((a, b) => b.select.roi - a.select.roi);
  const pairs = eligible.filter(x => x.validate.bets >= 100);
  const xs = pairs.map(x => x.select.roi), ys = pairs.map(x => x.validate.roi), mx = mean(xs), my = mean(ys);
  const corr = pairs.reduce((s, _, i) => s + (xs[i] - mx) * (ys[i] - my), 0) / Math.sqrt(xs.reduce((s, x) => s + (x - mx) ** 2, 0) * ys.reduce((s, y) => s + (y - my) ** 2, 0));
  // forecast accuracy of the pure models on all scored games (no betting)
  report[kind] = { combinations: all.length, eligible: eligible.length, positiveSelect: eligible.filter(x => x.select.roi > 0).length,
    positiveValidate: pairs.filter(x => x.validate.roi > 0).length, best: eligible[0], top10: eligible.slice(0, 10), top10Validate: mean(eligible.slice(0, 10).map(x => x.validate.roi)), allValidate: my, corr };
}
const acc = forecasts.map(f => {
  let em = 0, et = 0, n = 0;
  for (let k = 0; k < scored.length; k++) { const g = scored[k].g; if (g.period === 'seen') continue; em += Math.abs(f.margin[k] - (g.hs - g.as)); et += Math.abs(f.total[k] - (g.hs + g.as)); n++; }
  return { id: f.id, margin: em / n, total: et / n };
});
let lm = 0, lt = 0, ln = 0; for (const { g } of scored) { if (g.period === 'seen') continue; lm += Math.abs(-g.m.close.spread - (g.hs - g.as)); lt += Math.abs(g.m.close.total - (g.hs + g.as)); ln++; }

const sg = x => (x === null || x === undefined ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x * 100).toFixed(1)}%`);
const rng = s => (s.roi === null ? '–' : `${sg(s.roi - 1.96 * s.se)} to ${sg(s.roi + 1.96 * s.se)}`);
const desc = x => `${x.model}, model ${Math.round(x.mix * 100)}% / open line ${Math.round((1 - x.mix) * 100)}%, edge ${x.edge}`;
const md = ['# NCAA men\'s basketball: possession-based model search (NBA-72)', '',
  'Retrospective walk-forward. Box scores: SportsDataverse hoopR-mbb-data (ESPN data, CC BY 4.0). Lines: DraftKings via ESPN. Grid and rules fixed in `ncaa/search2.mjs` before the run.', '',
  '## Forecast accuracy, Dec 2025 – Apr 2026 (average miss, points)', '', '| | Margin | Total |', '| --- | ---: | ---: |',
  `| DraftKings closing line | ${(lm / ln).toFixed(2)} | ${(lt / ln).toFixed(2)} |`, ...acc.sort((a, b) => a.margin - b.margin).map(a => `| ${a.id} | ${a.margin.toFixed(2)} | ${a.total.toFixed(2)} |`), ''];
for (const kind of ['spread', 'total']) {
  const r = report[kind], b = r.best;
  md.push(`## ${kind === 'spread' ? 'Handicap (spread)' : 'Total points'}`, '', `${r.combinations} combinations, ${r.eligible} with 150+ bets in selection; ${r.positiveSelect} positive there.`, '', `**Selected:** ${desc(b)}`, '',
    '| Period | Bets | Won | Win rate | ROI | 95% range |', '| --- | ---: | ---: | ---: | ---: | --- |',
    ...['select', 'validate', 'seen'].map(p => `| ${{ select: 'Selection (Dec–Jan 2025-26)', validate: 'Validation (Feb–Apr 2026), never used to select', seen: '2026-27 from 1 Dec (seen before)' }[p]} | ${b[p].bets} | ${b[p].won} | ${b[p].bets ? (100 * b[p].won / b[p].bets).toFixed(1) + '%' : '–'} | ${sg(b[p].roi)} | ${rng(b[p])} |`), '',
    `Top 10 in selection: average validation ROI ${sg(r.top10Validate)} (all: ${sg(r.allValidate)}; ${r.positiveValidate} of ${r.eligible} positive in validation). Selection vs validation ROI correlation ${r.corr.toFixed(2)}.`, '',
    '| Top 10 (selection order) | Selection ROI | Validation ROI | 2026-27 ROI |', '| --- | ---: | ---: | ---: |', ...r.top10.map(x => `| ${desc(x)} | ${sg(x.select.roi)} (${x.select.bets}) | ${sg(x.validate.roi)} (${x.validate.bets}) | ${sg(x.seen.roi)} (${x.seen.bets}) |`), '');
}
fs.writeFileSync(path.join(DATA, 'tracking/ncaa/search2.md'), md.join('\n'));
fs.writeFileSync(path.join(DATA, 'tracking/ncaa/search2.json'), JSON.stringify({ report, accuracy: acc }, null, 1));
console.log(md.join('\n'));
