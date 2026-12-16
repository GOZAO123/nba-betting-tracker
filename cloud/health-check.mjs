#!/usr/bin/env node
// NBA-41: tell the owner the same day when OddsPapi has no player lines for our bookmaker.
//
//   node cloud/health-check.mjs --data <nba-betting-data checkout>
//
// Last step of the daily run, after the data is saved. It fails the run on purpose (so GitHub
// emails the owner, and pushes through the GitHub app) when the board frozen in this run has
// 0 player lines while ESPN lists NBA games for that slate day. Only the day's first
// empty board fails, so a broken day gives one alert, not one per run. Never sends an
// OddsPapi request.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import schedule from '../functions/espn-schedule.js';
import snapshot from '../functions/betano-snapshot.js';
import bookmakerLines from '../functions/betano-lines.js';

export const FRESH_MINUTES = 20;   // a board frozen in this run (a run takes about 3 minutes)

// The board that needs checking, or null: the newest board, frozen in this run, with no
// lines, and the first empty board of its slate day.
export function boardToCheck(boards, nowMs) {
  const sorted = [...boards].sort((a, b) => String(a.snapshotTakenAt).localeCompare(String(b.snapshotTakenAt)));
  const latest = sorted.at(-1);
  if (!latest || (latest.lines?.length ?? 0) > 0) return null;
  if (nowMs - Date.parse(latest.createdAt) > FRESH_MINUTES * 60000) return null;
  const emptyToday = sorted.filter(b => b.slateDay === latest.slateDay && !(b.lines?.length));
  return emptyToday[0] === latest ? latest : null;
}

export function alertText(board, games) {
  const at = new Date(Date.parse(board.snapshotTakenAt)).toLocaleString('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit' });
  const bookmaker = board.bookmaker ?? bookmakerLines.BOOKMAKER;   // NBA-42: the board's own bookmaker when known
  return `${board.slateDay}: ESPN lists ${games} NBA game${games === 1 ? '' : 's'}, but the ${bookmaker} snapshot at ${at} Lisbon has 0 player lines. ` +
    `OddsPapi is not delivering ${bookmaker} odds for these games, so there is no board today.`;
}

export async function healthCheck({ dataDir, nowMs = Date.now(), fetchImpl = fetch, log = console.log }) {
  const dir = join(dataDir, 'tracking', 'boards');
  const boards = existsSync(dir)
    ? readdirSync(dir).filter(n => /^board-.*\.json$/.test(n)).map(n => JSON.parse(readFileSync(join(dir, n), 'utf8')))
    : [];
  const board = boardToCheck(boards, nowMs);
  if (!board) { log('Bookmaker lines: OK (no new empty board).'); return { ok: true }; }
  const espn = await schedule.fetchFirstTipoff({ fetchImpl, day: board.slateDay, nowMs: 0, slateDayOf: snapshot.slateDay });
  if (!espn.ok) { log(`Bookmaker lines: empty board on ${board.slateDay}, but ESPN could not be checked (${espn.status ?? espn.reason}).`); return { ok: true }; }
  if (!espn.games) { log(`Bookmaker lines: empty board on ${board.slateDay}, and ESPN lists no games. OK.`); return { ok: true }; }
  const message = alertText(board, espn.games);
  log(`::error title=No bookmaker lines::${message}`);
  return { ok: false, message };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' } } });
  const result = await healthCheck({ dataDir: values.data });
  if (!result.ok) process.exit(1);
}
