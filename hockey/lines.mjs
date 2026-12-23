// Hockey lines and highlights (Hockey Tracker, app redesign 19 Dec 2026).
//
// Each frozen forecast becomes "lines", like the NBA board: the 60-minute result (1 / X / 2)
// and total goals over/under 4.5, 5.5 and 6.5. A line has the model's chance, Betano's price
// (from a snapshot taken before puck drop) and value = chance × price − 1.
//
// Highlight rule hk-hl-v1 (owner, 19 Dec 2026): value of at least +3% at Betano, at most one
// 1X2 highlight and one total-goals highlight per game (the best value of each). The chance is
// the model's own (untested models; no blend with Betano yet). Highlights are research
// candidates, not proven bets: tracking decides whether they are worth anything.

import { settle } from './settle.mjs';
import { regulationScore } from './poisson-model.mjs';

export const HL_RULE = Object.freeze({ version: 'hk-hl-v1', minValue: 0.03 });
const r3 = (x) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
const TOTALS = [4.5, 5.5, 6.5];
const KEY = { 4.5: '45', 5.5: '55', 6.5: '65' };

/** A price counts only if it was seen before puck drop (snapshot time, or an owner screenshot). */
export function priceUsable(price, startIso) {
  if (!price?.odds) return false;
  if (price.afterStart) return false; // matched only after face-off: information only
  if (price.source) return true; // owner screenshots, taken before the games (18 Dec)
  const t = Date.parse(price.takenAt ?? ''), s = Date.parse(startIso ?? '');
  return Number.isFinite(t) && Number.isFinite(s) && t < s;
}

/** All lines of one game, highlights marked, settled when the game is. */
export function gameLines(f, price, game) {
  const s = settle(f, game);
  const odds = priceUsable(price, f.start) ? price.odds : {};
  const close = priceUsable(price, f.start) ? price.close ?? {} : {};
  const lines = [];
  // Closing chance of a side, margin-free within its market (NBA-65).
  const closeChance = (mine, others) => {
    const all = [mine, ...others];
    if (!all.every((x) => Number.isFinite(x) && x > 1)) return null;
    return (1 / mine) / all.reduce((t, x) => t + 1 / x, 0);
  };
  const add = (mk, sel, ln, p, o, win, c, cq) => {
    const v = Number.isFinite(o) && o > 1 ? p * o - 1 : null;
    const res = s.state === 'void' ? 'void' : s.state === 'settled' ? (win() ? 'win' : 'loss') : null;
    lines.push({ mk, sel, ...(ln !== null ? { ln } : {}), p: r3(p), ...(Number.isFinite(o) ? { o } : {}), ...(v !== null ? { v: r3(v) } : {}), ...(res ? { res } : {}),
      ...(Number.isFinite(c) && c > 1 ? { c } : {}), ...(cq !== null && cq !== undefined ? { cq: r3(cq) } : {}) });
  };
  const R = f.regulation;
  add('1X2', '1', null, R.home, odds.p1, () => s.outcome === 'home', close.p1, closeChance(close.p1, [close.px, close.p2]));
  add('1X2', 'X', null, R.draw, odds.px, () => s.outcome === 'draw', close.px, closeChance(close.px, [close.p1, close.p2]));
  add('1X2', '2', null, R.away, odds.p2, () => s.outcome === 'away', close.p2, closeChance(close.p2, [close.p1, close.px]));
  for (const ln of TOTALS) {
    const po = f.over?.[ln];
    if (!Number.isFinite(po)) continue;
    const co = close['o' + KEY[ln]], cu = close['u' + KEY[ln]];
    add('TOT', 'O', ln, po, odds['o' + KEY[ln]], () => s.total > ln, co, closeChance(co, [cu]));
    add('TOT', 'U', ln, 1 - po, odds['u' + KEY[ln]], () => s.total < ln, cu, closeChance(cu, [co]));
  }
  for (const mk of ['1X2', 'TOT']) {
    const best = lines.filter((l) => l.mk === mk && Number.isFinite(l.v) && l.v >= HL_RULE.minValue).sort((a, b) => b.v - a.v)[0];
    if (best) best.hl = 1;
  }
  return { lines, settlement: s };
}

// The 60-minute score the bet was settled on (owner, 22 Dec: shown instead of Won/Lost), and the
// final score with OT/SO when the game went past 60 minutes. Nothing for unfinished or void games.
function scoreOf(g) {
  const reg = g ? regulationScore(g) : null;
  if (!reg || !g.decidedIn) return {};
  const extra = g.decidedIn === 'OT' || g.decidedIn === 'SO';
  return { sc: [reg.home, reg.away], ...(extra && Number.isInteger(g.homeGoals) && Number.isInteger(g.awayGoals) ? { fx: [g.homeGoals, g.awayGoals, g.decidedIn] } : {}) };
}

export const profitOf = (l) => (l.res === 'win' ? l.o - 1 : l.res === 'loss' ? -1 : l.res === 'void' ? 0 : null);

/**
 * Every highlight ever (compact rows for the Results tab) and calibration bins of every priced,
 * settled line and of the highlights (10 bins of the model's chance: [n, sum p, wins]).
 */
export function trackingOf(forecasts, gamesById, prices) {
  const history = [];
  // Benchmarks (owner, 20 Dec): in every settled game with all three 1X2 prices, a 1u bet on
  // Betano's favourite (lowest price) and on the model's favourite (highest chance), at the same
  // 12:00 prices. Compact rows: [day, league, Betano pick 0/1/2, its price, won 1/0, model pick, price, won].
  const bench = [];
  const calAll = Array.from({ length: 10 }, () => [0, 0, 0]), calHl = Array.from({ length: 10 }, () => [0, 0, 0]);
  for (const f of forecasts) {
    const { lines } = gameLines(f, prices[f.id], gamesById.get(f.id));
    const x = ['1', 'X', '2'].map((sel) => lines.find((l) => l.mk === '1X2' && l.sel === sel));
    if (x.every((l) => l && Number.isFinite(l.o) && (l.res === 'win' || l.res === 'loss'))) {
      const bi = x.reduce((b, l, i) => (l.o < x[b].o ? i : b), 0), mi = x.reduce((b, l, i) => (l.p > x[b].p ? i : b), 0);
      // The model's pick in every game (owner, 21 Dec): the priced line with the best value, 1X2 or
      // total goals, even below the +3% highlight bar. [8] price, [9] won, [10] line, [11] value.
      const priced = lines.filter((l) => Number.isFinite(l.o) && Number.isFinite(l.v) && (l.res === 'win' || l.res === 'loss'));
      const top = (ls) => ls.reduce((b, l) => (!b || l.v > b.v ? l : b), null);
      const best = top(priced);
      // Owner (23 Dec): the model picks one 1X2 bet and one total-goals bet in every game, tracked
      // apart. [12..15] best-value 1X2 line, [16..19] best-value total line (price, won, line, value).
      const pick4 = (l) => (l ? [l.o, l.res === 'win' ? 1 : 0, l.mk === '1X2' ? l.sel : `${l.sel}${l.ln}`, l.v] : [null, null, null, null]);
      bench.push([f.slateDay, f.league, bi, x[bi].o, x[bi].res === 'win' ? 1 : 0, mi, x[mi].o, x[mi].res === 'win' ? 1 : 0,
        ...pick4(best), ...pick4(top(priced.filter((l) => l.mk === '1X2'))), ...pick4(top(priced.filter((l) => l.mk === 'TOT')))]);
    }
    for (const l of lines) {
      if (l.res === 'win' || l.res === 'loss') {
        if (Number.isFinite(l.o)) {
          const b = calAll[Math.min(9, Math.floor(l.p * 10))]; b[0]++; b[1] += l.p; b[2] += l.res === 'win' ? 1 : 0;
        }
        if (l.hl) { const b = calHl[Math.min(9, Math.floor(l.p * 10))]; b[0]++; b[1] += l.p; b[2] += l.res === 'win' ? 1 : 0; }
      }
      if (!l.hl) continue;
      history.push({ ...scoreOf(gamesById.get(f.id)), d: f.slateDay, lg: f.league, t: f.start, h: f.home, a: f.away, mk: l.mk, sel: l.sel, ...(l.ln ? { ln: l.ln } : {}),
        p: l.p, o: l.o, v: l.v, res: l.res ?? 'pending', ...(profitOf(l) !== null ? { pf: r3(profitOf(l)) } : {}),
        ...(l.c ? { c: l.c } : {}), ...(Number.isFinite(l.cq) ? { cq: l.cq } : {}) });
    }
  }
  const round = (bins) => bins.map(([n, sp, w]) => [n, r3(sp), w]);
  return { history, bench, calib: { all: round(calAll), hl: round(calHl) } };
}
