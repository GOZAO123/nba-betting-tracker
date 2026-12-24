#!/usr/bin/env node
// Results tracking (NBA-20): does the board beat Betano's closing line, and how do its lines settle?
//
//   node odds/track-results.mjs [--db data/history.sqlite] [--raw-dir data/raw/odds]
//        [--tracking data/tracking] [--models data/models] [--fit-season 2025-26]
//
// 1. Decisions (frozen once). For each slate day with a morning snapshot, the board is built
//    from that snapshot and the injury report saved with it, and written to
//    data/tracking/decisions-<slate day>.json. An existing decisions file is never rewritten,
//    so later model changes can't improve past results.
// 2. Closing line. The same game, player, market and line in that day's closing snapshot.
//    Closing line value (CLV) of the board's side = morning price / Betano's margin-free
//    closing price - 1. Positive CLV over many lines is the earliest honest sign of an edge.
// 3. Result. From the NBA.com box scores: win, loss, or void when the player didn't play.
//    Lines whose game isn't in the store yet stay pending.
//
// The report covers three groups: highlighted lines, every line the board rated positive, and
// all lines (the board's side on each), with 95% intervals. Lines of one player and game are
// correlated, so intervals are clustered by player and game.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { seasonEndingYear } from '../history/nba-stats-gamelog.mjs';
import { readBetanoLines } from './betano-lines.mjs';
import { fitBestModel, MODEL_VERSION } from './best-model.mjs';
import { buildBoard, RESEARCH_SINCE } from './daily-board.mjs';
import { SHADOWS, shadowHighlights, resultSummary, disagreementTable, formatShadowReport } from './shadow-boards.mjs';
import { RACE, RACE_SINCE, raceChances, raceHighlights, recentreShifts, seasonValuesReader, raceSummary, formatRaceReport } from './shadow-race.mjs';
import { bookmakerSplit, formatBookmakerSplit } from './bookmaker-split.mjs';
import { injuryComparison, formatInjuryComparison } from '../history/injury-compare.mjs';
import { loadSpreads, blowoutTable, formatBlowoutTable } from '../history/blowout-spreads.mjs';
import catalogueFile from '../functions/betano-catalogue.json' with { type: 'json' };

const MARKET_STAT = {
  PTS: g => g.pts, REB: g => g.reb, AST: g => g.ast, '3PT': g => g.fg3m,
  PR: g => g.pts + g.reb, PA: g => g.pts + g.ast, RA: g => g.reb + g.ast, PRA: g => g.pts + g.reb + g.ast
};
const lineKey = l => `${l.fixtureId}|${l.oddspapiPlayerId}|${l.market}|${l.line}`;
const noVigOver = l => (1 / l.over) / (1 / l.over + 1 / l.under);

// Slate day (06:00–06:00 Lisbon) of a UTC file stamp.
function slateDayOf(iso) {
  const ms = Date.parse(iso);
  const fmt = t => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', hourCycle: 'h23' }).format(new Date(ms)));
  return hour >= 6 ? fmt(ms) : fmt(ms - 7 * 3600000);
}

// A snapshot can already carry the next slate's first game (22 Dec 23:45 UTC: Portland, tip-off
// 00:30 UTC on 24 Dec = slate 23 Dec). A board keeps only its own slate's games.
export function slateLines(lines, day) {
  return lines.filter(l => { const t = Date.parse(l.startTime ?? ''); return Number.isFinite(t) && slateDayOf(new Date(t).toISOString()) === day; });
}

// Odds files by slate day: the first one taken from 10:00 Lisbon is the decision snapshot,
// the last one is the closing snapshot (when it is a different file).
export function snapshotsBySlate(files) {
  const days = new Map();
  for (const name of files) {
    const m = name.match(/^odds-by-tournaments-132-betano\.pt-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.json$/);
    if (!m) continue;
    const takenAt = `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
    const day = slateDayOf(takenAt);
    const list = days.get(day) ?? [];
    list.push({ name, takenAt });
    days.set(day, list);
  }
  const out = [];
  for (const [day, list] of days) {
    list.sort((a, b) => a.takenAt.localeCompare(b.takenAt));
    const lisbonHour = t => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', hourCycle: 'h23' }).format(new Date(t)));
    const decision = list.find(s => lisbonHour(s.takenAt) >= 10 || lisbonHour(s.takenAt) < 6) ?? null;
    const closing = list.at(-1);
    out.push({ day, decision, closing: closing && decision && closing.name !== decision.name ? closing : null,
      all: list.filter(s => lisbonHour(s.takenAt) >= 10 || lisbonHour(s.takenAt) < 6) });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

// Freeze the board's view of every scored line.
export function decisionRecord(board, snapshot) {
  return {
    schemaVersion: 1, slateDay: snapshot.day, snapshotTakenAt: snapshot.decision.takenAt, createdAt: board.createdAt,
    ...(board.researchOnly ? { researchOnly: true } : {}),   // NBA-40 review, 24 Dec: no highlights
    ...(snapshot.bookmaker ? { bookmaker: snapshot.bookmaker } : {}),   // NBA-42: from 16 Dec; older boards: by date
    modelVersion: board.modelVersion, fitSeason: board.fitSeason, modelWeight: board.modelWeight, minValue: board.minValue,
    injuryReport: board.injuryReport ? { entries: board.injuryReport.entries, out: board.injuryReport.out } : null,
    openLines: board.openLines, players: board.players, highlighted: board.highlighted, averageMargin: board.averageMargin,
    assumptions: board.assumptions, listedOut: board.listedOut ?? [], uncertainPlayers: board.uncertainPlayers ?? [],
    roleChangePlayers: board.roleChangePlayers ?? [], unmatchedPlayers: board.unmatchedPlayers ?? [],
    lines: board.rows.filter(r => r.forecast !== null && r.forecast !== undefined).map(r => ({
      key: lineKey(r), fixtureId: r.fixtureId, startTime: r.startTime, gameDate: r.gameDate,
      playerId: r.playerId, teamId: r.teamId, playerName: r.playerName, market: r.market, line: r.line,
      over: r.over, under: r.under, forecast: r.forecast, modelPOver: r.modelPOver, pOver: r.pOver,
      side: r.bestSide, value: r.bestValue, highlight: r.highlight, injuryStatus: r.injuryStatus ?? null, roleChange: r.roleChange
    }))
  };
}

// NBA-43: the player's usual minutes before a game: average of his last 5 games of the same
// season before that date (at least 3), so only earlier games are used. Null when unknown.
const usualMinutesQuery = new WeakMap();
export function usualMinutes(store, playerId, gameDate) {
  if (!usualMinutesQuery.has(store.db)) {
    usualMinutesQuery.set(store.db, store.db.prepare(`SELECT pg.minutes FROM player_game pg JOIN game g USING(game_id)
      WHERE pg.player_id = ? AND g.game_date < ? AND g.season_start_year = (SELECT season_start_year FROM game WHERE game_date <= ? ORDER BY game_date DESC LIMIT 1)
      AND pg.minutes IS NOT NULL ORDER BY g.game_date DESC LIMIT 5`));
  }
  const rows = usualMinutesQuery.get(store.db).all(playerId, gameDate, gameDate);
  if (rows.length < 3) return null;
  return rows.reduce((s, r) => s + r.minutes, 0) / rows.length;
}

// Closing price and result for one frozen line.
export function settleLine(store, line, closingByKey) {
  const price = line.side === 'over' ? line.over : line.under;
  const closing = closingByKey?.get(line.key) ?? null;
  let clv = null;
  let priceMove = null;
  if (closing && closing.over && closing.under) {
    const fair = line.side === 'over' ? noVigOver(closing) : 1 - noVigOver(closing);
    clv = price * fair - 1;                                        // value at the margin-free closing odds
    priceMove = price / (line.side === 'over' ? closing.over : closing.under) - 1;   // > 0: we got a better price than the close
  }
  const teamPlayed = store.db.prepare(`SELECT 1 FROM player_game pg JOIN game g USING(game_id)
    WHERE pg.team_id = ? AND g.game_date = ? LIMIT 1`).get(line.teamId, line.gameDate);
  let result = 'pending';
  let actual = null;
  let minutes = null;
  if (teamPlayed) {
    const row = store.db.prepare(`SELECT pg.* FROM player_game pg JOIN game g USING(game_id)
      WHERE pg.player_id = ? AND g.game_date = ?`).get(line.playerId, line.gameDate);
    // Betano.pt: a player bet stands if the player took the court at all; void only if he didn't play.
    // The box score lists only players who appeared, including seconds-long cameos at 0 minutes.
    if (!row) result = 'void';
    else {
      actual = MARKET_STAT[line.market](row);
      minutes = Number.isFinite(row.minutes) ? row.minutes : null;
      const over = actual > line.line;
      result = (line.side === 'over') === over ? 'win' : 'loss';
    }
  }
  return { price, closingOver: closing?.over ?? null, closingUnder: closing?.under ?? null, clv, priceMove, actual, result,
    minutes: result === 'void' ? 0 : minutes, usualMinutes: result === 'pending' ? null : usualMinutes(store, line.playerId, line.gameDate),
    profit: result === 'win' ? price - 1 : result === 'loss' ? -1 : result === 'void' ? 0 : null };
}

// Mean with a 95% interval clustered by player and game.
function clusteredMean(items, value) {
  const usable = items.filter(i => value(i) !== null && Number.isFinite(value(i)));
  const n = usable.length;
  if (!n) return { n: 0, mean: null, low: null, high: null };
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

export function summarise(settled) {
  const morning = settled.filter(l => !l.closingOnly);
  const closingHighlights = settled.filter(l => l.closingOnly);
  const groups = {
    highlighted: morning.filter(l => l.highlight),
    closingHighlighted: closingHighlights,
    positiveValue: morning.filter(l => l.value > 0),
    all: morning
  };
  const out = {};
  for (const [name, list] of Object.entries(groups)) {
    const decided = list.filter(l => l.result === 'win' || l.result === 'loss');
    out[name] = {
      lines: list.length,
      withClosing: list.filter(l => l.clv !== null).length,
      clv: clusteredMean(list, l => l.clv),
      priceMove: clusteredMean(list, l => l.priceMove ?? null),
      beatClose: list.filter(l => l.priceMove > 0).length,
      sameAsClose: list.filter(l => l.priceMove === 0).length,
      settled: decided.length, wins: decided.filter(l => l.result === 'win').length,
      voids: list.filter(l => l.result === 'void').length, pending: list.filter(l => l.result === 'pending').length,
      roi: clusteredMean(decided, l => l.profit),
      // Calibration: the board's chance for its side vs how often that side won.
      expectedWinRate: decided.length ? decided.reduce((s, l) => s + (l.side === 'over' ? l.pOver : 1 - l.pOver), 0) / decided.length : null,
      winRate: decided.length ? decided.filter(l => l.result === 'win').length / decided.length : null
    };
  }
  return out;
}

// Minutes warning (owner, 22 Dec; tracking only, never changes a highlight). Betano's line far from our forecast
// usually means news about the player's minutes the model hasn't seen: an under whose line is at least 1.6x our
// forecast (Alvarado, 21 Dec: PTS 8.5 vs 4.6, then +20 minutes), or an over whose forecast is 1.6x the line.
// The 1.6 was picked on 8-21 Dec data, so only slates from 22 Dec on are a fair test.
export const MINUTES_WARNING = Object.freeze({ ratio: 1.6, fairFrom: '2026-12-22' });
export function minutesWarning(l) {
  const f = Number(l?.forecast), line = Number(l?.line);
  if (!(f > 0) || !(line > 0)) return false;
  return l.side === 'under' ? line >= MINUTES_WARNING.ratio * f : l.side === 'over' ? f >= MINUTES_WARNING.ratio * line : false;
}
export function minutesWarningTable(settled) {
  const hl = settled.filter(l => l.closingOnly && (l.result === 'win' || l.result === 'loss'));
  const row = (name, list) => {
    const n = list.length, w = list.filter(l => l.result === 'win').length, pf = list.reduce((t, l) => t + (l.profit ?? 0), 0);
    const up = list.filter(l => Number.isFinite(l.minutes) && Number.isFinite(l.usualMinutes) && Math.abs(l.minutes - l.usualMinutes) >= 5).length;
    return { name, lines: n, wins: w, profit: Number(pf.toFixed(2)), roi: n ? Number((pf / n).toFixed(4)) : null, minutesSwing5: up };
  };
  const part = (from) => { const xs = hl.filter(l => !from || l.day >= from); return [row('Warning', xs.filter(minutesWarning)), row('No warning', xs.filter(l => !minutesWarning(l)))]; };
  return { ratio: MINUTES_WARNING.ratio, fairFrom: MINUTES_WARNING.fairFrom, fair: part(MINUTES_WARNING.fairFrom), all: part(null) };
}
export function formatMinutesWarning(t) {
  const line = r => `| ${r.name} | ${r.lines} | ${r.wins} | ${r.profit >= 0 ? '+' : ''}${r.profit.toFixed(2)}u | ${r.roi === null ? '–' : pct(r.roi)} | ${r.minutesSwing5} |`;
  return ['## Minutes warning (tracking only)', '',
    `Closing-board highlights where Betano's line is far from our forecast (under: line at least ${t.ratio}x the forecast; over: forecast at least ${t.ratio}x the line). It never changes a highlight.`, '',
    `| From ${t.fairFrom} (fair test) | Lines | Won | Profit | ROI | Minutes ±5 vs usual |`, '| --- | ---: | ---: | ---: | ---: | ---: |', ...t.fair.map(line), '',
    '| All tracked days (threshold chosen on these) | Lines | Won | Profit | ROI | Minutes ±5 vs usual |', '| --- | ---: | ---: | ---: | ---: | ---: |', ...t.all.map(line), ''].join('\n');
}

const pct = v => v === null ? '–' : (v >= 0 ? '+' : '') + (100 * v).toFixed(1) + '%';
const interval = s => s.n ? `${pct(s.mean)} (95%: ${pct(s.low)} to ${pct(s.high)}; ${s.n} lines, ${s.clusters} player-games)` : '–';
export function formatReport({ days, summary }) {
  const out = ['# Board results tracking', '', `Slate days tracked: ${days.length ? days.join(', ') : 'none yet'}.`, ''];
  const names = { highlighted: 'Morning board: highlighted lines', closingHighlighted: 'Closing board: highlighted lines (results only)',
    positiveValue: 'Morning board: lines rated positive', all: "Morning board: all lines (the board's side)" };
  for (const [key, label] of Object.entries(names)) {
    const s = summary[key];
    out.push(`## ${label}`, '',
      `- Lines: ${s.lines} (${s.withClosing} with a closing price)`,
      `- Price vs Betano's closing price (same side): ${interval(s.priceMove)}; better ${s.beatClose}, same ${s.sameAsClose}, worse ${s.withClosing - s.beatClose - s.sameAsClose}`,
      `- Value at the closing odds with Betano's margin removed: ${interval(s.clv)}`,
      `- Settled: ${s.settled} (${s.wins} won), void ${s.voids}, pending ${s.pending}`,
      `- Win rate: ${s.winRate === null ? '–' : (100 * s.winRate).toFixed(1) + '%'} vs ${s.expectedWinRate === null ? '–' : (100 * s.expectedWinRate).toFixed(1) + '%'} expected by the board`,
      `- Return per 1 € staked: ${interval(s.roi)}`, '');
  }
  out.push('How to read this: "value at the closing odds" is the earliest honest test of an edge. It starts around -7% to -13% ' +
    'because Betano\'s margin is in our price; it only turns positive when our side moves our way by more than the margin. ' +
    'With a few nights of data every interval is wide; nothing here is proof until an interval clears zero.');
  return out.join('\n');
}

// Shadow boards vs the official board on the same days, and the disagreement table.
export function shadowSummary(settled, shadowLines) {
  const shadows = SHADOWS.map(rule => {
    const lines = shadowLines.filter(l => l.shadow === rule.id);
    const days = [...new Set(settled.filter(l => l.day >= rule.since).map(l => l.day))].sort();
    return { id: rule.id, label: rule.label, since: rule.since, days,
      morning: resultSummary(lines.filter(l => l.board === 'morning')), closing: resultSummary(lines.filter(l => l.board === 'closing')) };
  });
  const official = Object.fromEntries(SHADOWS.map(rule => [rule.id, {
    morning: resultSummary(settled.filter(l => l.day >= rule.since && !l.closingOnly && l.highlight).map(l => ({ ...l, officialHighlight: true, officialSide: l.side }))),
    closing: resultSummary(settled.filter(l => l.day >= rule.since && l.closingOnly).map(l => ({ ...l, officialHighlight: true, officialSide: l.side })))
  }]));
  return { shadows, official, disagreement: disagreementTable(settled.filter(l => !l.closingOnly)) };
}

// The fields of a race highlight kept in results.json (the full line is in the frozen board).
const RACE_HIGHLIGHT_FIELDS = ['day', 'board', 'shadow', 'prospective', 'modelVersion', 'key', 'gameDate', 'fixtureId', 'playerId', 'playerName',
  'market', 'line', 'side', 'price', 'pOver', 'value', 'officialSide', 'officialHighlight', 'result', 'actual', 'profit', 'clv', 'overVotes', 'underVotes', 'voters'];
const compactRaceHighlight = l => Object.fromEntries(RACE_HIGHLIGHT_FIELDS.filter(k => l[k] !== undefined).map(k => [k, l[k]]));

// NBA-41: race boards next to the official board on the same days, prospective and
// retrospective apart, plus the prediction-quality sections.
export function raceBoards(settled, raceHighlightLines, raceLines) {
  const asOfficial = l => ({ ...l, officialHighlight: true, officialSide: l.side });
  const part = (lines, official, prospective) => {
    const inPart = l => (l.day >= RACE_SINCE) === prospective;
    const days = [...new Set(raceLines.filter(inPart).map(l => l.day))].sort();
    return { days,
      morning: resultSummary(official ? settled.filter(l => inPart(l) && !l.closingOnly && l.highlight).map(asOfficial) : lines.filter(l => inPart(l) && l.board === 'morning')),
      closing: resultSummary(official ? settled.filter(l => inPart(l) && l.closingOnly).map(asOfficial) : lines.filter(l => inPart(l) && l.board === 'closing')) };
  };
  const boards = [{ id: 'R1', label: 'Race 1: official board (best-v2)', prospective: part(null, true, true), retrospective: part(null, true, false) },
    ...RACE.map(rule => {
      const lines = raceHighlightLines.filter(l => l.shadow === rule.id);
      return { id: rule.id, label: rule.label, since: rule.since, prospective: part(lines, false, true), retrospective: part(lines, false, false) };
    })];
  return { since: RACE_SINCE, sections: raceSummary(raceLines), boards };
}

function log(...args) { console.log(...args); }

export function run(argv) {
  const { values } = parseArgs({ args: argv, options: {
    db: { type: 'string', default: 'data/history.sqlite' },
    'raw-dir': { type: 'string', default: 'data/raw/odds' },
    tracking: { type: 'string', default: 'data/tracking' },
    models: { type: 'string', default: 'data/models' },
    'fit-season': { type: 'string', default: '2025-26' }
  } });
  const rawDir = values['raw-dir'];
  const injuryDir = join(rawDir, '..', 'injuries');
  mkdirSync(values.tracking, { recursive: true });
  const store = openBoxScoreStore(values.db);
  try {
    const modelFile = join(values.models, `${MODEL_VERSION}-${values['fit-season']}.json`);
    let model = null;
    const loadModel = () => {
      if (model) return model;
      if (existsSync(modelFile)) model = JSON.parse(readFileSync(modelFile, 'utf8'));
      else {
        log(`Fitting the model on ${values['fit-season']} (about a minute, once)...`);
        model = fitBestModel(store, { fitSeason: seasonEndingYear(values['fit-season']) });
        mkdirSync(values.models, { recursive: true });
        writeFileSync(modelFile, JSON.stringify(model));
      }
      return model;
    };
    const readLines = name => readBetanoLines(JSON.parse(readFileSync(join(rawDir, name), 'utf8')), catalogueFile).lines;
    const settled = [];
    const shadowLines = [];   // NBA-35: shadow boards, kept apart from the official numbers
    const raceLines = [];     // NBA-41: every contestant's chance on every frozen morning line
    const raceHighlightLines = [];
    const bookmakerOfDay = {};   // NBA-42: the frozen board's own bookmaker, when it recorded one
    const seasonValues = seasonValuesReader(store);
    const days = [];
    const boards = [];
    const boardsDir = join(values.tracking, 'boards');
    mkdirSync(boardsDir, { recursive: true });
    // Every snapshot's board is frozen once, from that snapshot and the injury report saved with it.
    const frozenBoard = (snap, entry) => {
      const stamp = entry.name.match(/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)/)[1];
      const file = join(boardsDir, `board-${stamp}.json`);
      if (!existsSync(file)) {
        const injuryFile = join(injuryDir, `snapshot-injuries-${stamp}.json`);
        const injuries = existsSync(injuryFile) ? JSON.parse(readFileSync(injuryFile, 'utf8')) : null;
        const lines = slateLines(readLines(entry.name), snap.day);
        const board = buildBoard(store, loadModel(), lines, { injuries, researchOnly: snap.day >= RESEARCH_SINCE });
        const bookmaker = lines.find(l => l.bookmaker)?.bookmaker ?? null;
        writeFileSync(file, JSON.stringify(decisionRecord(board, { day: snap.day, decision: entry, bookmaker }), null, 2));
        log(`Froze the ${snap.day} board from ${entry.takenAt}: ${board.openLines} open lines, ${board.highlighted} highlighted.`);
      }
      return JSON.parse(readFileSync(file, 'utf8'));
    };
    // 1. Freeze every snapshot on this machine (once each), and keep each day's closing prices.
    for (const snap of snapshotsBySlate(existsSync(rawDir) ? readdirSync(rawDir) : [])) {
      const withLines = snap.all.map(entry => ({ entry, board: frozenBoard(snap, entry) })).filter(b => b.board.lines.length > 0);
      if (withLines.length > 1) {
        const last = withLines.at(-1).entry;
        const prices = Object.fromEntries(readLines(last.name).map(l => [lineKey(l), { over: l.over, under: l.under }]));
        writeFileSync(join(values.tracking, `closing-${snap.day}.json`), JSON.stringify({ takenAt: last.takenAt, prices }));
      }
    }
    // 2. Settle every day from the frozen files, so days whose snapshots are no longer on this
    //    machine keep counting.
    const byDay = new Map();
    for (const name of readdirSync(boardsDir).filter(n => /^board-.*\.json$/.test(n)).sort()) {
      const board = JSON.parse(readFileSync(join(boardsDir, name), 'utf8'));
      if (!board.lines.length) continue;                    // no games, or lines not posted yet
      const list = byDay.get(board.slateDay) ?? [];
      list.push(board);
      byDay.set(board.slateDay, list);
    }
    for (const [day, list] of [...byDay].sort((a, b) => a[0].localeCompare(b[0]))) {
      const first = list[0];
      const last = list.at(-1);
      const file = join(values.tracking, `decisions-${day}.json`);
      if (!existsSync(file) || JSON.parse(readFileSync(file, 'utf8')).lines.length === 0) {
        writeFileSync(file, JSON.stringify(first, null, 2));
      }
      const decisions = JSON.parse(readFileSync(file, 'utf8'));
      if (decisions.bookmaker) bookmakerOfDay[day] = decisions.bookmaker;
      const closingFile = join(values.tracking, `closing-${day}.json`);
      const closing = existsSync(closingFile) ? JSON.parse(readFileSync(closingFile, 'utf8')) : null;
      const closingByKey = closing ? new Map(Object.entries(closing.prices)) : null;
      for (const line of decisions.lines) settled.push({ ...line, day, board: 'morning', ...settleLine(store, line, closingByKey) });
      // The last board of the day (what the app shows at night): results only.
      const separate = last.snapshotTakenAt !== decisions.snapshotTakenAt;
      const closingSettled = last.lines.map(line => ({ ...line, day, board: 'closing', ...settleLine(store, line, null) }));
      if (separate) settled.push(...closingSettled.filter(l => l.highlight).map(l => ({ ...l, closingOnly: true })));
      boards.push({ day, board: last, takenAt: last.snapshotTakenAt, lines: closingSettled,
        morning: { takenAt: decisions.snapshotTakenAt,
          prices: Object.fromEntries(decisions.lines.map(l => [l.key, { over: l.over, under: l.under }])),
          highlighted: decisions.lines.filter(l => l.highlight)
          .map(l => settled.find(x => x.board === 'morning' && x.key === l.key && x.gameDate === l.gameDate)) } });
      // NBA-41 model race: point-in-time inputs only (lines settled on earlier slate days,
      // games before each line's game date). Days before RACE_SINCE are a retrospective replay.
      const shifts = recentreShifts(settled.filter(l => l.board === 'morning' && !l.closingOnly && l.day < day));
      const chancesOf = l => raceChances(l, { shifts, seasonRows: seasonValues(l.playerId, l.gameDate) });
      const prospective = day >= RACE_SINCE;
      for (const l of settled.filter(x => x.day === day && x.board === 'morning' && !x.closingOnly)) {
        const c = chancesOf(l);
        if (!c) continue;
        raceLines.push({ day, key: l.key, gameDate: l.gameDate, fixtureId: l.fixtureId, playerId: l.playerId, playerName: l.playerName,
          market: l.market, line: l.line, over: l.over, under: l.under, modelVersion: decisions.modelVersion, bookmaker: decisions.bookmaker ?? null, prospective,
          result: l.result, actual: l.actual, y: (l.result === 'win' || l.result === 'loss') && Number.isFinite(l.actual) ? (l.actual > l.line ? 1 : 0) : null,
          p: c.p, shift: c.shift, seasonBase: c.seasonBase, voters: c.voters, overVotes: c.overVotes, underVotes: c.underVotes });
      }
      for (const rule of RACE) {
        raceHighlightLines.push(...raceHighlights(decisions.lines, rule.id, chancesOf).map(l => ({ ...l, day, board: 'morning', prospective, modelVersion: decisions.modelVersion, ...settleLine(store, l, closingByKey) })));
        if (separate) raceHighlightLines.push(...raceHighlights(last.lines, rule.id, chancesOf).map(l => ({ ...l, day, board: 'closing', prospective, modelVersion: last.modelVersion, ...settleLine(store, l, null) })));
      }
      for (const rule of SHADOWS) {
        if (day < rule.since) continue;
        shadowLines.push(...shadowHighlights(decisions.lines, rule).map(l => ({ ...l, day, board: 'morning', ...settleLine(store, l, closingByKey) })));
        if (separate) shadowLines.push(...shadowHighlights(last.lines, rule).map(l => ({ ...l, day, board: 'closing', ...settleLine(store, l, null) })));
      }
      days.push(day);
    }
    const summary = summarise(settled);
    const shadow = shadowSummary(settled, shadowLines);
    const race = raceBoards(settled, raceHighlightLines, raceLines);
    const split = bookmakerSplit(settled, bookmakerOfDay);
    // NBA-44: official NBA vs ESPN injury reports, for every frozen board with both saved.
    let injuries = [];
    try {
      const frozen = readdirSync(boardsDir).filter(n => /^board-.*\.json$/.test(n)).sort().map(n => JSON.parse(readFileSync(join(boardsDir, n), 'utf8')));
      injuries = injuryComparison({ boards: frozen, injuryDir: join(values.tracking, '..', 'raw', 'injuries'), store });
    } catch (error) { log(`Injury-report comparison skipped: ${error.message}`); }
    // NBA-45: blowout-risk flag from the pre-game spread (tracking only).
    let blowout = null;
    try {
      const teamAbbr = new Map(store.db.prepare('SELECT team_id, abbreviation FROM team').all().map(t => [t.team_id, t.abbreviation]));
      blowout = blowoutTable(settled, loadSpreads(values.tracking), teamAbbr);
    } catch (error) { log(`Blowout table skipped: ${error.message}`); }
    const report = formatReport({ days, summary }) + '\n\n' + formatShadowReport(shadow) + '\n' + formatRaceReport(race) + '\n' + formatBookmakerSplit(split) + '\n' + formatInjuryComparison(injuries) + (blowout ? '\n' + formatBlowoutTable(blowout) : '') + '\n' + formatMinutesWarning(minutesWarningTable(settled));
    writeFileSync(join(values.tracking, 'results.md'), report + '\n');
    writeFileSync(join(values.tracking, 'results.json'), JSON.stringify({ createdAt: new Date().toISOString(), days, summary, minutesWarning: minutesWarningTable(settled),
      shadow: { shadows: shadow.shadows, official: shadow.official }, disagreement: shadow.disagreement, lines: settled, shadowLines,
      race: { since: race.since, sections: race.sections, boards: race.boards }, bookmakerSplit: split, bookmakerOfDay, injuryComparison: injuries, blowout, raceLines,
      raceHighlightLines: raceHighlightLines.map(compactRaceHighlight) }, null, 2));
    log(report);
    return { days, summary, settled, boards, shadow, shadowLines, race, raceLines, raceHighlightLines, bookmakerSplit: split };
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { run(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
