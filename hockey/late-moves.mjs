// Late price moves before face-off (Hockey Tracker, NBA-67). Read-only study on the stored
// Betano price histories (free /v4/historical-odds, copied to raw/hockey/odds/closing/).
// Question: how often, how much and when do prices move between the 12:00 snapshot and
// face-off, and do they move towards or against our highlights?
//
// Moves are measured on Betano's margin-free chance (1X2: home win; totals: Over 5.5), in
// percentage points, so a change of margin alone is not counted as a move.

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadClosing } from './prices.mjs';
import { trackingOf } from './lines.mjs';

const MIN = 60_000;
// Checkpoints in minutes before face-off; 0 = last price before face-off (the close).
export const CHECKPOINTS = Object.freeze([120, 60, 30, 15, 5, 0]);
const PATHS = { p1: ['153', '153'], px: ['153', '154'], p2: ['153', '155'], o55: ['1526', '1526'], u55: ['1526', '1527'] };

/** Betano's active price of one outcome at time t (last active tick at or before t). */
export function priceAt(ticks, t) {
  let best = null;
  for (const x of ticks ?? []) {
    const at = Date.parse(x?.createdAt ?? '');
    if (!(at <= t) || !(Number.isFinite(x?.price) && x.price > 1)) continue;
    if (!best || at >= best.at) best = { at, price: x.price, active: x.active !== false };
  }
  return best?.active ? best.price : null;
}

/** Margin-free home-win and Over 5.5 chances at time t, or nulls. */
export function chancesAt(history, t) {
  const p = Object.fromEntries(Object.entries(PATHS).map(([k, [m, o]]) => [k, priceAt(history?.markets?.[m]?.outcomes?.[o]?.players?.['0'], t)]));
  const home = p.p1 && p.px && p.p2 ? (1 / p.p1) / (1 / p.p1 + 1 / p.px + 1 / p.p2) : null;
  const draw = p.p1 && p.px && p.p2 ? (1 / p.px) / (1 / p.p1 + 1 / p.px + 1 / p.p2) : null;
  const over = p.o55 && p.u55 ? (1 / p.o55) / (1 / p.o55 + 1 / p.u55) : null;
  return { home, draw, away: home !== null ? 1 - home - draw : null, over, prices: p };
}

/** One record per game with a stored history: chances at 12:00 snapshot time and each checkpoint. */
export function gameMoves(dataDir, trackDir) {
  const out = [];
  for (const f of readdirSync(trackDir).filter((x) => /^prices-\d{4}-\d{2}-\d{2}\.json$/.test(x)).sort()) {
    const day = f.slice(7, 17);
    const ff = join(trackDir, `forecasts-${day}.json`);
    if (!existsSync(ff)) continue;
    const prices = JSON.parse(readFileSync(join(trackDir, f), 'utf8'));
    const forecasts = JSON.parse(readFileSync(ff, 'utf8'));
    const { history: hl } = trackingOf(forecasts, new Map(), prices);
    for (const fc of forecasts) {
      const pr = prices[fc.id];
      const h = pr?.fixtureId ? loadClosing(dataDir, pr.fixtureId) : null;
      if (!h) continue;
      const start = Date.parse(fc.start), taken = Date.parse(pr.takenAt ?? '');
      if (!Number.isFinite(start) || !Number.isFinite(taken) || taken >= start) continue;
      const at = { snap: chancesAt(h, taken) };
      for (const m of CHECKPOINTS) at[m] = chancesAt(h, start - m * MIN - (m === 0 ? 1 : 0));
      out.push({ id: fc.id, day, league: fc.league, home: fc.home, away: fc.away, start, minutesFromSnapToStart: Math.round((start - taken) / MIN), at,
        highlights: hl.filter((x) => x.h === fc.home && x.a === fc.away && x.d === day) });
    }
  }
  return out;
}

const pp = (x) => (x === null || !Number.isFinite(x) ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(100 * x).toFixed(1)}`);
const size = (x) => (x === null || !Number.isFinite(x) ? '–' : `${(100 * x).toFixed(1)} pp`);
const pct = (x) => (x === null || !Number.isFinite(x) ? '–' : `${(100 * x).toFixed(1)}%`);
const avg = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const share = (xs, f) => (xs.length ? `${Math.round((100 * xs.filter(f).length) / xs.length)}%` : '–');

/** The highlighted side's margin-free chance (1X2 side or Over/Under 5.5). */
function sideChance(c, r) {
  if (r.mk === '1X2') return r.sel === '1' ? c.home : r.sel === 'X' ? c.draw : c.away;
  if (r.mk === 'TOT' && r.ln === 5.5) return r.sel === 'O' ? c.over : c.over === null ? null : 1 - c.over;
  return null;
}

export function lateMovesReport(games, { now = Date.now() } = {}) {
  const L = [];
  L.push('# Late Betano price moves before face-off (NBA-67)', '');
  L.push(`Generated ${new Date(now).toISOString().slice(0, 16).replace('T', ' ')} UTC from the stored Betano price histories (free, no OddsPapi requests). Moves are changes in Betano's margin-free chance, in percentage points (pp): 1X2 = home win, totals = Over 5.5. "12:00" = the snapshot the highlights use.`, '');
  L.push(`Games with a price history: **${games.length}**${games.length < 150 ? ' (too few for firm conclusions; aim for 150+)' : ''}.`, '');
  const steps = [['12:00', 'snap'], ...CHECKPOINTS.map((m) => [m ? `${m} min` : 'close', m])];
  for (const [label, key] of [['1X2 (home win chance)', 'home'], ['Over 5.5 chance', 'over']]) {
    L.push(`## ${label}: when prices move`, '');
    L.push('| From → to | Games | Average size of move | Moved ≥ 2 pp | Moved ≥ 5 pp |', '| --- | ---: | --- | --- | --- |');
    for (let i = 0; i < steps.length - 1; i++) {
      const [la, ka] = steps[i], [lb, kb] = steps[i + 1];
      const d = games.map((g) => (g.at[ka][key] !== null && g.at[kb][key] !== null ? g.at[kb][key] - g.at[ka][key] : null)).filter((x) => x !== null);
      L.push(`| ${la} → ${lb} | ${d.length} | ${size(avg(d.map(Math.abs)))} | ${share(d, (x) => Math.abs(x) >= 0.02)} | ${share(d, (x) => Math.abs(x) >= 0.05)} |`);
    }
    const tot = games.map((g) => (g.at.snap[key] !== null && g.at[0][key] !== null ? g.at[0][key] - g.at.snap[key] : null)).filter((x) => x !== null);
    L.push(`| **12:00 → close** | ${tot.length} | ${size(avg(tot.map(Math.abs)))} | ${share(tot, (x) => Math.abs(x) >= 0.02)} | ${share(tot, (x) => Math.abs(x) >= 0.05)} |`, '');
  }
  L.push('## By league (1X2, 12:00 → close)', '', '| League | Games | Average size of move | Moved ≥ 2 pp | Share of the move after 15 min before |', '| --- | ---: | --- | --- | --- |');
  for (const lg of [...new Set(games.map((g) => g.league))].sort()) {
    const gs = games.filter((g) => g.league === lg && g.at.snap.home !== null && g.at[0].home !== null);
    const tot = gs.map((g) => Math.abs(g.at[0].home - g.at.snap.home)), late = gs.map((g) => (g.at[15].home !== null ? Math.abs(g.at[0].home - g.at[15].home) : 0));
    const s = tot.reduce((a, b) => a + b, 0);
    L.push(`| ${lg} | ${gs.length} | ${size(avg(tot))} | ${share(tot, (x) => x >= 0.02)} | ${s ? `${Math.round((100 * late.reduce((a, b) => a + b, 0)) / s)}%` : '–'} |`);
  }
  L.push('', '## Our highlights: did the market move towards us?', '');
  const rows = games.flatMap((g) => g.highlights.map((r) => ({ g, r, a: sideChance(g.at.snap, r), b: sideChance(g.at[0], r), m15: sideChance(g.at[15], r) }))).filter((x) => x.a !== null && x.b !== null);
  if (!rows.length) L.push('No highlights with a price history yet.', '');
  else {
    const d = rows.map((x) => x.b - x.a);
    L.push(`${rows.length} highlight${rows.length === 1 ? "" : "s"}. Towards us (chance of our side went up ≥ 1 pp): ${d.filter((x) => x >= 0.01).length}; against us (≤ −1 pp): ${d.filter((x) => x <= -0.01).length}; about the same: ${d.filter((x) => Math.abs(x) < 0.01).length}. Average change of our side's chance 12:00 → close: ${pp(avg(d))} pp.`, '');
    L.push('| Day | League | Game | Highlight | Chance at 12:00 | 15 min before | Close | Change |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const x of rows.slice(-40)) L.push(`| ${x.g.day} | ${x.g.league} | ${x.g.home} – ${x.g.away} | ${x.r.mk === '1X2' ? x.r.sel : `${x.r.sel === 'O' ? 'Over' : 'Under'} ${x.r.ln}`} @ ${x.r.o} | ${pct(x.a)} | ${pct(x.m15)} | ${pct(x.b)} | ${pp(x.b - x.a)} |`);
    L.push('');
  }
  L.push('Read with care: few games, one bookmaker, and a move can be margin rebalancing as well as news. This is a study only; nothing here changes the board.', '');
  return L.join('\n');
}

export function writeLateMoves(dataDir, trackDir, { now = Date.now() } = {}) {
  const games = gameMoves(dataDir, trackDir);
  writeFileSync(join(trackDir, 'late-moves.md'), lateMovesReport(games, { now }));
  return games.length;
}
