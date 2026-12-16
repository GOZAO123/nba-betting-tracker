// Blowout-risk flag from the pre-game spread (NBA-45). Tracking only: nothing here changes a
// board or a highlight.
//
// Fixed on 16 Dec 2026 (owner): a game is flagged when ESPN's pre-game spread is 10 points or more
// either way. It counts from the 17 Dec slate on (prospective).
//
// The spread is read from ESPN's free scoreboard by the daily run, only once the slate day has a
// snapshot (the run starts right after each one). For each game, the FIRST reading taken while the
// game hasn't started is kept and never overwritten: the spread as known right after the
// decision snapshot, before tip-off.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clusteredMean } from '../odds/shadow-race.mjs';

export const BLOWOUT_SPREAD = 10;
export const BLOWOUT_SINCE = '2026-12-17';
const SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
// ESPN abbreviations that differ from NBA.com's (same list as functions/espn-injuries.js).
const ALIASES = { GS: 'GSW', NY: 'NYK', NO: 'NOP', SA: 'SAS', UTAH: 'UTA', WSH: 'WAS' };
const abbr = a => { const x = String(a ?? '').toUpperCase(); return ALIASES[x] ?? x; };

// One scoreboard -> [{ eventId, startTime, state, home, away, homeSpread, overUnder, details, provider }].
export function scoreboardSpreads(board) {
  const out = [];
  for (const event of board?.events ?? []) {
    const c = event?.competitions?.[0];
    if (!c) continue;
    const side = s => c.competitors?.find(x => x.homeAway === s)?.team?.abbreviation;
    const odds = c.odds?.[0] ?? null;
    let homeSpread = Number.isFinite(Number(odds?.spread)) ? Number(odds.spread) : null;
    // `spread` is the home team's line (negative when home is favoured); check it against `details`.
    const d = String(odds?.details ?? '').match(/^([A-Z]+)\s+([+-]?\d+(?:\.\d+)?)$/);
    if (d && homeSpread !== null) {
      const fav = abbr(d[1]);
      const size = Math.abs(Number(d[2]));
      const implied = fav === abbr(side('home')) ? -size : fav === abbr(side('away')) ? size : null;
      if (implied !== null && Math.abs(implied - homeSpread) > 0.01) homeSpread = null;   // contradictory: unknown
    }
    if (String(odds?.details ?? '').toUpperCase() === 'EVEN') homeSpread = 0;
    out.push({ eventId: String(event.id ?? ''), startTime: event.date ?? c.date ?? null, state: c.status?.type?.state ?? null,
      home: abbr(side('home')), away: abbr(side('away')), homeSpread, overUnder: Number.isFinite(Number(odds?.overUnder)) ? Number(odds.overUnder) : null,
      details: odds?.details ?? null, provider: odds?.provider?.name ?? null });
  }
  return out;
}

// Keep the first pre-game reading of each game in tracking/spreads/<slate day>.json.
export function recordSpreads(file, games, nowIso) {
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { games: {} };
  let added = 0;
  for (const g of games) {
    if (g.state !== 'pre' || g.homeSpread === null || !g.eventId || all.games[g.eventId]) continue;
    all.games[g.eventId] = { ...g, readAt: nowIso };
    added += 1;
  }
  if (added) writeFileSync(file, JSON.stringify(all, null, 2));
  return added;
}

// The daily run: read today's scoreboard (one free ESPN request) for each slate day given.
export async function captureSpreads({ trackingDir, slateDays, nowMs, fetchImpl = fetch }) {
  const dir = join(trackingDir, 'spreads');
  mkdirSync(dir, { recursive: true });
  let added = 0;
  for (const day of slateDays) {
    const response = await fetchImpl(`${SCOREBOARD}?dates=${day.replace(/-/g, '')}`, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`ESPN scoreboard HTTP ${response.status}`);
    added += recordSpreads(join(dir, `${day}.json`), scoreboardSpreads(await response.json()), new Date(nowMs).toISOString());
  }
  return added;
}

// Spread of each settled line's game: by slate day and team. `teamAbbr`: teamId -> abbreviation.
export function loadSpreads(trackingDir) {
  const dir = join(trackingDir, 'spreads');
  if (!existsSync(dir)) return {};
  const byDay = {};
  for (const name of readdirSync(dir).filter(n => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))) {
    const day = name.slice(0, 10);
    const games = Object.values(JSON.parse(readFileSync(join(dir, name), 'utf8')).games ?? {});
    byDay[day] = new Map(games.flatMap(g => [[g.home, g], [g.away, g]]));
  }
  return byDay;
}

const noVigOver = l => (1 / l.over) / (1 / l.over + 1 / l.under);

// Tracking table: every settled morning line from BLOWOUT_SINCE, flagged or not, by the board's side.
export function blowoutTable(settled, spreadsByDay, teamAbbr) {
  const rows = [];
  const lines = settled.filter(l => !l.closingOnly && l.day >= BLOWOUT_SINCE && (l.result === 'win' || l.result === 'loss')
    && Number.isFinite(l.actual) && l.over > 1 && l.under > 1).map(l => {
    const game = spreadsByDay[l.day]?.get(teamAbbr.get(l.teamId));
    return game ? { ...l, flagged: Math.abs(game.homeSpread) >= BLOWOUT_SPREAD, overHappened: l.actual > l.line ? 1 : 0, bookOver: noVigOver(l) } : null;
  }).filter(Boolean);
  for (const flagged of [true, false]) {
    for (const side of ['over', 'under']) {
      const all = lines.filter(l => l.flagged === flagged && l.side === side);
      const hl = all.filter(l => l.highlight);
      // How the side did against the bookmaker's own margin-free chance for that side.
      const gap = clusteredMean(all, l => (side === 'over' ? l.overHappened - l.bookOver : (1 - l.overHappened) - (1 - l.bookOver)));
      rows.push({ flagged, side, lines: all.length, playerGames: gap.clusters,
        bookSaid: all.length ? all.reduce((s, l) => s + (side === 'over' ? l.bookOver : 1 - l.bookOver), 0) / all.length : null,
        happened: all.length ? all.reduce((s, l) => s + (side === 'over' ? l.overHappened : 1 - l.overHappened), 0) / all.length : null,
        gap, highlights: hl.length, highlightWins: hl.filter(l => l.result === 'win').length,
        highlightProfit: hl.reduce((s, l) => s + (l.profit ?? 0), 0) });
    }
  }
  return { since: BLOWOUT_SINCE, cutOff: BLOWOUT_SPREAD, matched: lines.length, rows };
}

const pc = v => (v === null || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
const pts = v => (v === null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(100 * v).toFixed(1)}`);

export function formatBlowoutTable(t) {
  const out = [`## Blowout risk: pre-game spread of ${t.cutOff}+ points (NBA-45, tracking only)`, '',
    `Every settled morning line from the ${t.since} slate on, by the board's side. A game is flagged when ESPN's pre-game spread (first reading before tip-off) is ${t.cutOff} points or more either way. "Happened − bookmaker" is how often that side won minus the bookmaker's margin-free chance for it, in points, with a 95% range clustered by player-game. Fixed rule: no other cut-off or slice is read from this table.`, ''];
  if (!t.matched) return [...out, 'No settled line with a recorded spread yet.', ''].join('\n');
  out.push('| Game | Side | Lines | Player-games | Bookmaker said | Happened | Happened − bookmaker (95%) | Highlights: won / lost | Highlight profit |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |');
  for (const r of t.rows) {
    const g = r.gap.n ? `${pts(r.gap.mean)} (${pts(r.gap.low)} to ${pts(r.gap.high)})` : '–';
    out.push(`| ${r.flagged ? `Spread ${t.cutOff}+` : `Spread under ${t.cutOff}`} | ${r.side} | ${r.lines} | ${r.playerGames} | ${pc(r.bookSaid)} | ${pc(r.happened)} | ${g} | ${r.highlightWins} / ${r.highlights - r.highlightWins} | ${r.highlights ? `${r.highlightProfit >= 0 ? '+' : '−'}${Math.abs(r.highlightProfit).toFixed(2)}u` : '–'} |`);
  }
  out.push('');
  return out.join('\n');
}
