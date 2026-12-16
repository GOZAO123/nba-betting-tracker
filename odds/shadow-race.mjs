// The model race (NBA-41, owner's decision of 16 Dec 2026). Tracking only: these boards are
// never picks, never shown as recommendations, and never change the official board, its
// highlights, the app or the tracking summary.
//
// Every contestant gives a chance of the over on the SAME frozen lines as the official board
// (same snapshot, same prices, same exclusions). No extra OddsPapi request is used: the inputs
// are the frozen boards, the box-score store and earlier settled lines.
//
//   Bookmaker  the margin-free price. The yardstick: it is scored, but never highlights.
//   R1         best-v2 as it is: 50% model, 50% bookmaker. This IS the official board.
//   R2         best-v2 re-centred on 2026-27: the model's P(over) plus a per-market shift learned
//              only from lines settled on earlier slate days, then 50/50 with the bookmaker.
//   R3         20% model, 80% bookmaker.
//   R4         season-average baseline: the player's 2026-27 average before the game date
//              (rounded normal with his own spread; Poisson for 3PT), then 50/50 with the bookmaker.
//   R5         the average of R1–R4's chances, with an agreement count (how many of R1–R4 would
//              highlight each side). It highlights only when the averaged chance clears the
//              value bar against the price, never by counting votes.
//   D          shadow board D (NBA-35), shown in the scoring as a control. It does not vote.
//
// Every board uses the official highlight rule: value of at least +3% against the price, at
// most one line per player, game and market, never for a role change or an uncertain status.
//
// Fixed on 16 Dec 2026, before the race starts. No changes mid-race: a change is a new board
// with its own start date. Days from RACE_SINCE on are prospective and count. Earlier frozen
// days (from 8 Dec) are replayed and labelled retrospective: they never count toward a winner.

import { roundedNormalProbabilities, poissonProbabilities } from '../market-count-distributions.mjs';
import { UNCERTAIN, SHADOWS } from './shadow-boards.mjs';

export const RACE_SINCE = '2026-12-17';   // first slate day after the merge (owner, 16 Dec)
export const MIN_VALUE = 0.03;
export const RECENTRE = { prior: 100, maxShift: 0.10 };   // shift = (won − predicted) / (n + 100), at most ±10 pts
export const SEASON_AVERAGE = { minGames: 5, minSd: 1 };

export const RACE = [
  { id: 'R2', label: 'Race 2: best-v2 re-centred on 2026-27 (per market, earlier lines only)', since: RACE_SINCE },
  { id: 'R3', label: 'Race 3: 80% bookmaker / 20% model', since: RACE_SINCE },
  { id: 'R4', label: 'Race 4: season-average baseline (50/50 with the bookmaker)', since: RACE_SINCE },
  { id: 'R5', label: 'Race 5: average of boards 1–4 (agreement count as a column)', since: RACE_SINCE }
];
export const VOTERS = ['R1', 'R2', 'R3', 'R4'];
export const CONTESTANTS = ['book', 'R1', 'R2', 'R3', 'R4', 'R5', 'D'];
export const CONTESTANT_LABELS = {
  book: 'Bookmaker (margin-free price)', R1: 'Race 1: best-v2 = official board', R2: 'Race 2: re-centred',
  R3: 'Race 3: 80% bookmaker', R4: 'Race 4: season average', R5: 'Race 5: average of 1–4', D: 'Shadow D (control)'
};

// Bookmaker periods. Prices up to 10 Dec are Betano, from 13 Dec bwin.pt (NBA-42). Since
// 16 Dec the day's bookmaker is chosen each day (Betano first, bwin.pt as the backup) and
// frozen boards record it: a board's own bookmaker wins over the dates.
export const PERIODS = [
  { id: 'betano-1', label: 'Betano (until 10 Dec)', from: '0000-00-00', to: '2026-12-10' },
  { id: 'bwin', label: 'bwin.pt (PTS, REB, AST, 3PT only)', from: '2026-12-13', to: '9999-12-31' },
  { id: 'betano-2', label: 'Betano (back from the bwin.pt period; 8 markets)', from: null, to: null }
];
export const periodOf = (day, bookmaker = null) => {
  if (bookmaker === 'bwin.pt') return 'bwin';
  if (bookmaker === 'betano.pt') return day <= '2026-12-10' ? 'betano-1' : 'betano-2';
  return PERIODS.find(p => p.from && day >= p.from && day <= p.to)?.id ?? 'other';
};

const noVigOver = l => (1 / l.over) / (1 / l.over + 1 / l.under);
const clamp = (p, lo = 0.001, hi = 0.999) => Math.min(hi, Math.max(lo, p));
const D_RULE = SHADOWS.find(s => s.id === 'D');

// R2: per-market shift from settled morning lines of earlier slate days (all lines, not only
// highlights): (over won − model's P(over)) summed, divided by n + 100, capped at ±10 pts.
// With no earlier lines the shift is 0. Positive = more overs.
export function recentreShifts(earlierLines) {
  const acc = {};
  for (const l of earlierLines) {
    if (!(l.result === 'win' || l.result === 'loss') || !Number.isFinite(l.modelPOver) || !Number.isFinite(l.actual)) continue;
    const a = acc[l.market] ?? (acc[l.market] = { n: 0, diff: 0 });
    a.n += 1;
    a.diff += (l.actual > l.line ? 1 : 0) - l.modelPOver;
  }
  const shifts = {};
  for (const [market, a] of Object.entries(acc)) {
    shifts[market] = { n: a.n, shift: Math.max(-RECENTRE.maxShift, Math.min(RECENTRE.maxShift, a.diff / (a.n + RECENTRE.prior))) };
  }
  return shifts;
}

const MARKET_STAT = {
  PTS: g => g.pts, REB: g => g.reb, AST: g => g.ast, '3PT': g => g.fg3m,
  PR: g => g.pts + g.reb, PA: g => g.pts + g.ast, RA: g => g.reb + g.ast, PRA: g => g.pts + g.reb + g.ast
};
export const seasonOf = gameDate => {
  const [y, m] = gameDate.split('-').map(Number);
  return m >= 8 ? y : y - 1;
};

// R4's raw chance of the over from a list of the player's earlier stat values this season.
export function seasonAverageChance(values, market, line) {
  if (values.length < SEASON_AVERAGE.minGames) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  const sd = Math.max(SEASON_AVERAGE.minSd, Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / (values.length - 1)));
  const over = market === '3PT' ? poissonProbabilities(mean, line, 1e-12).over : roundedNormalProbabilities(mean, sd, line).over;
  return clamp(over, 0.01, 0.99);
}

// Earlier games of one player this season, read once per player and date. Only games before
// the line's game date are used, so the baseline is point-in-time.
export function seasonValuesReader(store) {
  const query = store.db.prepare(`SELECT pg.* FROM player_game pg JOIN game g USING(game_id)
    WHERE pg.player_id = ? AND g.season_start_year = ? AND g.game_date < ? ORDER BY g.game_date`);
  const cache = new Map();
  return (playerId, gameDate) => {
    const key = `${playerId}|${gameDate}`;
    if (!cache.has(key)) cache.set(key, query.all(playerId, seasonOf(gameDate), gameDate));
    return cache.get(key);
  };
}

// Every contestant's chance of the over on one frozen line. Null where a contestant has no view.
export function raceChances(l, { shifts = {}, seasonRows = null } = {}) {
  if (!Number.isFinite(l.modelPOver) || !(l.over > 1) || !(l.under > 1)) return null;
  const book = noVigOver(l);
  const model = clamp(l.modelPOver);
  const shift = shifts[l.market]?.shift ?? 0;
  let base = null;
  if (seasonRows) {
    const values = seasonRows.map(MARKET_STAT[l.market]).filter(Number.isFinite);
    base = seasonAverageChance(values, l.market, l.line);
  }
  const p = {
    book,
    R1: 0.5 * model + 0.5 * book,
    R2: 0.5 * clamp(model + shift) + 0.5 * book,
    R3: 0.2 * model + 0.8 * book,
    R4: base === null ? null : 0.5 * base + 0.5 * book,
    D: D_RULE.modelWeight * clamp(model - D_RULE.overShift) + (1 - D_RULE.modelWeight) * book
  };
  const voters = VOTERS.filter(id => p[id] !== null);
  p.R5 = voters.reduce((s, id) => s + p[id], 0) / voters.length;
  let overVotes = 0;
  let underVotes = 0;
  for (const id of voters) {
    const side = valueSide(l, p[id]);
    if (side?.side === 'over') overVotes += 1;
    else if (side?.side === 'under') underVotes += 1;
  }
  return { p, seasonBase: base, shift, voters: voters.length, overVotes, underVotes };
}

// The side a chance would highlight against the price, before exclusions; null below the bar.
export function valueSide(l, pOver) {
  const evOver = pOver * l.over - 1;
  const evUnder = (1 - pOver) * l.under - 1;
  const best = evOver >= evUnder ? { side: 'over', value: evOver } : { side: 'under', value: evUnder };
  return best.value >= MIN_VALUE ? best : null;
}

// The highlights of one race board on one frozen board. `chancesOf(line)` gives raceChances().
export function raceHighlights(lines, id, chancesOf) {
  const scored = [];
  for (const l of lines) {
    if (l.roleChange || UNCERTAIN.has(l.injuryStatus)) continue;
    const c = chancesOf(l);
    const pOver = c?.p?.[id];
    if (pOver === null || pOver === undefined) continue;
    const best = valueSide(l, pOver);
    if (!best) continue;
    const extra = id === 'R5' ? { overVotes: c.overVotes, underVotes: c.underVotes, voters: c.voters } : {};
    scored.push({ ...l, officialSide: l.side, officialHighlight: l.highlight === true, side: best.side, value: best.value, pOver, shadow: id, ...extra });
  }
  scored.sort((a, b) => b.value - a.value);
  const taken = new Set();
  return scored.filter(l => {
    const key = `${l.playerId}|${l.fixtureId}|${l.market}`;
    if (taken.has(key)) return false;
    taken.add(key);
    return true;
  });
}

// Mean with a 95% interval clustered by player and game (same method as the main report).
export function clusteredMean(items, value) {
  const usable = items.filter(i => Number.isFinite(value(i)));
  const n = usable.length;
  if (!n) return { n: 0, clusters: 0, mean: null, low: null, high: null };
  const mean = usable.reduce((s, i) => s + value(i), 0) / n;
  const clusters = new Map();
  for (const i of usable) {
    const k = `${i.playerId}|${i.fixtureId}`;
    clusters.set(k, (clusters.get(k) ?? 0) + (value(i) - mean));
  }
  const g = clusters.size;
  const variance = g > 1 ? (g / (g - 1)) * [...clusters.values()].reduce((s, e) => s + e * e, 0) / (n * n) : null;
  const se = variance === null ? null : Math.sqrt(variance);
  return { n, clusters: g, mean, low: se === null ? null : mean - 1.96 * se, high: se === null ? null : mean + 1.96 * se };
}

const logLoss = (p, y) => -(y ? Math.log(clamp(p)) : Math.log(1 - clamp(p)));

// Ranking: chance that a line that went over got a higher chance than one that went under (ties half).
export function auc(pairs) {
  const sorted = [...pairs].sort((a, b) => a.p - b.p);
  let rankSum = 0;
  let pos = 0;
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j < sorted.length && sorted[j].p === sorted[i].p) j += 1;
    const avgRank = (i + j + 1) / 2;
    for (let k = i; k < j; k++) if (sorted[k].y) { rankSum += avgRank; pos += 1; }
    i = j;
  }
  const neg = sorted.length - pos;
  return pos && neg ? (rankSum - pos * (pos + 1) / 2) / (pos * neg) : null;
}

// Calibration error: 10 equal-width bins, weighted gap between predicted and happened.
export function calibrationError(pairs) {
  if (!pairs.length) return null;
  const bins = Array.from({ length: 10 }, () => ({ n: 0, p: 0, y: 0 }));
  for (const { p, y } of pairs) {
    const b = bins[Math.min(9, Math.floor(p * 10))];
    b.n += 1; b.p += p; b.y += y;
  }
  return bins.reduce((s, b) => s + (b.n ? Math.abs(b.p - b.y) : 0), 0) / pairs.length;
}

// Prediction quality of every contestant on the same decided lines (only lines where every
// contestant has a view, so the comparison is like for like).
export function scoreContestants(raceLines) {
  const usable = raceLines.filter(l => (l.y === 0 || l.y === 1) && CONTESTANTS.every(id => Number.isFinite(l.p[id])));
  const rows = CONTESTANTS.map(id => {
    const pairs = usable.map(l => ({ p: l.p[id], y: l.y }));
    const vsBook = clusteredMean(usable, l => logLoss(l.p[id], l.y) - logLoss(l.p.book, l.y));
    return {
      id, label: CONTESTANT_LABELS[id], lines: usable.length, playerGames: new Set(usable.map(l => `${l.playerId}|${l.fixtureId}`)).size,
      logLoss: usable.length ? usable.reduce((s, l) => s + logLoss(l.p[id], l.y), 0) / usable.length : null,
      vsBook: id === 'book' ? null : vsBook,
      auc: auc(pairs), predictedOver: usable.length ? pairs.reduce((s, x) => s + x.p, 0) / usable.length : null,
      happenedOver: usable.length ? pairs.reduce((s, x) => s + x.y, 0) / usable.length : null,
      calibrationError: calibrationError(pairs)
    };
  });
  return { lines: usable.length, skipped: raceLines.length - usable.length, rows };
}

// Agreement: how many of R1–R4 highlight the same side, and how often that side won.
export function agreementTable(raceLines) {
  const decided = raceLines.filter(l => l.y === 0 || l.y === 1);
  const groups = new Map();
  for (const l of decided) {
    const top = Math.max(l.overVotes, l.underVotes);
    const side = top === 0 || l.overVotes === l.underVotes ? null : l.overVotes > l.underVotes ? 'over' : 'under';
    const label = side ? `${top}/${l.voters} same side` : top === 0 ? 'no board highlights' : 'boards split';
    const g = groups.get(label) ?? { label, top: side ? top : top === 0 ? -1 : 0, list: [] };
    g.list.push({ ...l, sideOf: side });
    groups.set(label, g);
  }
  return [...groups.values()].sort((a, b) => b.top - a.top).map(g => {
    const withSide = g.list.filter(l => l.sideOf);
    const chance = (l, p) => (l.sideOf === 'over' ? p : 1 - p);
    const mean = f => (withSide.length ? withSide.reduce((s, l) => s + f(l), 0) / withSide.length : null);
    return {
      agreement: g.label, lines: g.list.length, playerGames: new Set(g.list.map(l => `${l.playerId}|${l.fixtureId}`)).size,
      bookSaid: mean(l => chance(l, l.p.book)), averageSaid: mean(l => chance(l, l.p.R5)),
      happened: mean(l => ((l.y === 1) === (l.sideOf === 'over') ? 1 : 0))
    };
  });
}

// Group race lines by bookmaker period and model version, prospective and retrospective apart.
export function raceSummary(raceLines) {
  const sections = [];
  for (const prospective of [true, false]) {
    const part = raceLines.filter(l => l.prospective === prospective);
    const keyOf = l => `${periodOf(l.day, l.bookmaker)}|${l.modelVersion}`;
    const keys = [...new Set(part.map(keyOf))].sort();
    for (const key of keys) {
      const [period, modelVersion] = key.split('|');
      const lines = part.filter(l => keyOf(l) === key);
      sections.push({
        prospective, period, periodLabel: PERIODS.find(p => p.id === period)?.label ?? period, modelVersion,
        days: [...new Set(lines.map(l => l.day))].sort(), scoring: scoreContestants(lines), agreement: agreementTable(lines)
      });
    }
  }
  return sections;
}

const pc = v => (v === null || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
const signed = (v, d = 1) => (v === null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`);
const units = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}u`;
const ci = s => (s && s.n ? `${signed(s.mean, 4)} (95%: ${signed(s.low, 4)} to ${signed(s.high, 4)})` : '–');

export function formatRaceReport({ since, sections, boards }) {
  const out = ['## Model race (NBA-41, tracking only, never shown as picks)', '',
    `Fixed on 16 Dec 2026. Counts from the ${since} slate on (prospective). Earlier days are a retrospective replay over the frozen lines: shown for information, never counted toward a winner.`,
    'Judged mainly on prediction quality against the bookmaker\'s own price on every settled morning line: log loss (lower is better), ranking (0.5 = coin flip) and calibration error (lower is better). Profit counts second. "vs bookmaker" below zero means better than the price; an interval that crosses zero shows nothing yet.', ''];
  for (const s of sections) {
    out.push(`### ${s.prospective ? 'Prospective' : 'Retrospective replay (does not count)'}: ${s.periodLabel}, model ${s.modelVersion}`, '',
      `Days: ${s.days.join(', ')}. Lines scored: ${s.scoring.lines}${s.scoring.skipped ? ` (${s.scoring.skipped} left out: not settled, or no season average yet)` : ''}.`, '',
      '| Contestant | Lines | Player-games | Log loss | vs bookmaker (log loss) | Ranking | Predicted over | Happened over | Calibration error |',
      '| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |');
    for (const r of s.scoring.rows) {
      out.push(`| ${r.label} | ${r.lines} | ${r.playerGames} | ${r.logLoss === null ? '–' : r.logLoss.toFixed(4)} | ${r.id === 'book' ? 'reference' : ci(r.vsBook)} | ${r.auc === null ? '–' : r.auc.toFixed(3)} | ${pc(r.predictedOver)} | ${pc(r.happenedOver)} | ${r.calibrationError === null ? '–' : (100 * r.calibrationError).toFixed(1) + ' pts'} |`);
    }
    out.push('', 'Agreement (how many of boards 1–4 highlight the same side; agreement is not independent confirmation, the boards share data):', '',
      '| Agreement | Lines | Player-games | Bookmaker said | Average said | Happened |', '| --- | ---: | ---: | ---: | ---: | ---: |');
    for (const a of s.agreement) out.push(`| ${a.agreement} | ${a.lines} | ${a.playerGames} | ${pc(a.bookSaid)} | ${pc(a.averageSaid)} | ${pc(a.happened)} |`);
    out.push('');
  }
  out.push('### Race highlights (profit counts second)', '',
    '| Board | Kind | Days | Highlights | Won / lost | Void | Expected | Happened | Profit | Per 1u | Value at close | Same pick as official |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const b of boards) {
    for (const kind of ['prospective', 'retrospective']) {
      const k = b[kind];
      if (!k.days.length) continue;
      for (const board of ['morning', 'closing']) {
        const s = k[board];
        out.push(`| ${b.label}, ${board} | ${kind === 'prospective' ? 'counts' : 'retrospective'} | ${k.days.length} | ${s.lines} | ${s.wins} / ${s.settled - s.wins} | ${s.voids} | ${pc(s.expectedWinRate)} | ${pc(s.winRate)} | ${units(s.profit)} | ${s.roi === null ? '–' : signed(100 * s.roi) + '%'} | ${s.clv === null ? '–' : signed(100 * s.clv) + '%'} | ${s.alsoOfficial} |`);
      }
    }
  }
  out.push('', 'No board here is a pick or a recommendation. Any edge is unproven until tracking shows one.', '');
  return out.join('\n');
}
