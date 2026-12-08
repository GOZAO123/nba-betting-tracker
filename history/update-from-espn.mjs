#!/usr/bin/env node
// Load finished NBA games from ESPN into the store (NBA-25), for where NBA.com stats can't be
// reached (cloud servers). One scoreboard request per US date, one summary request per game.
//
//   node history/update-from-espn.mjs --date 2026-12-07 [--to 2026-12-08] [--db data/history.sqlite]
//   node history/update-from-espn.mjs --date 2026-12-07 --compare     (check only, writes nothing)
//
// --compare parses the same games without importing and compares every player line with the
// NBA.com rows already stored for that date: points, rebounds, assists, threes and minutes.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from './box-score-store.mjs';
import { parseEspnSummary, storeIdentity } from './espn-boxscore.mjs';

const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';

async function getJson(fetchImpl, url) {
  const response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`ESPN returned HTTP ${response.status} for ${url.replace(BASE, '')}.`);
  const text = await response.text();
  return { json: JSON.parse(text), text };
}

export function datesBetween(from, to) {
  const out = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse((to ?? from) + 'T00:00:00Z'); t += 86400000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  if (out.length > 31) throw new Error('At most 31 days at a time.');
  return out;
}

// Compare ESPN rows with the NBA.com rows of the same date (by player and stat).
export function compareWithStore(store, gameDate, rows) {
  const stored = store.db.prepare(`SELECT pg.player_id, pg.minutes, pg.pts, pg.reb, pg.ast, pg.fg3m FROM player_game pg
    JOIN game g USING(game_id) WHERE g.game_date = ? AND g.game_id NOT LIKE 'E%'`).all(gameDate);
  const byPlayer = new Map(stored.map(r => [r.player_id, r]));
  const result = { lines: rows.length, matched: 0, statMismatches: [], minuteGaps: 0, notInNba: [] };
  for (const row of rows) {
    const nba = byPlayer.get(row.playerId);
    if (!nba) { result.notInNba.push(row.playerName); continue; }
    result.matched++;
    for (const stat of ['pts', 'reb', 'ast', 'fg3m']) {
      if (nba[stat] !== row[stat]) result.statMismatches.push(`${row.playerName} ${stat}: NBA.com ${nba[stat]}, ESPN ${row[stat]}`);
    }
    if (Math.abs(nba.minutes - row.minutes) > 1) result.minuteGaps++;   // ESPN rounds minutes
  }
  return result;
}

export async function updateFromEspn({ store, dates, compare = false, fetchImpl = fetch, rawDir = null, saveRaw = null, log = console.log }) {
  const summary = { games: 0, imported: 0, skipped: 0, rows: 0, rejected: 0, newPlayers: [], comparisons: [] };
  for (const date of dates) {
    const { json: board } = await getJson(fetchImpl, `${BASE}/scoreboard?dates=${date.replace(/-/g, '')}`);
    for (const event of board.events ?? []) {
      if (event.status?.type?.completed !== true) continue;
      summary.games++;
      const { json, text } = await getJson(fetchImpl, `${BASE}/summary?event=${encodeURIComponent(event.id)}`);
      const identity = storeIdentity(store);
      const parsedGame = parseEspnSummary(json, compare ? { ...identity, hasGame: () => false } : identity);
      if (parsedGame.skipped) { summary.skipped++; continue; }
      const { parsed } = parsedGame;
      summary.rows += parsed.rows.length;
      summary.rejected += parsed.rejected.length;
      summary.newPlayers.push(...parsedGame.newPlayers);
      if (compare) {
        summary.comparisons.push({ eventId: parsedGame.eventId, ...compareWithStore(store, parsedGame.gameDate, parsed.rows) });
        continue;
      }
      let rawPath = saveRaw ? saveRaw(parsedGame, text) : null;
      if (!saveRaw && rawDir) {
        mkdirSync(rawDir, { recursive: true });
        rawPath = join(rawDir, `espn-summary-${parsedGame.eventId}.json`);
        writeFileSync(rawPath, text);
      }
      store.importGameLog({ parsed, raw: new TextEncoder().encode(text), source: 'espn summary', fetchedAt: new Date().toISOString(), rawPath });
      summary.imported++;
      log(`${parsedGame.gameDate} ESPN ${parsedGame.eventId}: ${parsed.rows.length} rows${parsed.rejected.length ? `, ${parsed.rejected.length} rejected` : ''}`);
    }
  }
  return summary;
}

export async function run(argv) {
  const { values } = parseArgs({ args: argv, options: {
    date: { type: 'string' }, to: { type: 'string' }, compare: { type: 'boolean', default: false },
    db: { type: 'string', default: 'data/history.sqlite' }, 'raw-dir': { type: 'string', default: 'data/raw/espn' }
  } });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(values.date ?? '')) throw new Error('Give --date YYYY-MM-DD (US date).');
  const store = openBoxScoreStore(values.db);
  try {
    const result = await updateFromEspn({ store, dates: datesBetween(values.date, values.to), compare: values.compare,
      rawDir: values.compare ? null : values['raw-dir'] });
    if (values.compare) {
      const total = result.comparisons.reduce((a, c) => ({ lines: a.lines + c.lines, matched: a.matched + c.matched,
        mismatches: a.mismatches + c.statMismatches.length, minuteGaps: a.minuteGaps + c.minuteGaps }), { lines: 0, matched: 0, mismatches: 0, minuteGaps: 0 });
      console.log(`Compared ${result.comparisons.length} games: ${total.lines} ESPN lines, ${total.matched} matched to NBA.com players, ` +
        `${total.mismatches} stat differences, ${total.minuteGaps} minute gaps over 1 minute.`);
      for (const c of result.comparisons) {
        for (const m of c.statMismatches) console.log(`  difference: ${m}`);
        if (c.notInNba.length) console.log(`  ESPN ${c.eventId} players not matched: ${c.notInNba.join(', ')}`);
      }
      console.log(total.lines && total.mismatches === 0 && total.matched === total.lines ? 'RESULT: ESPN AGREES' : 'RESULT: CHECK THE DIFFERENCES');
    } else {
      console.log(`ESPN: ${result.games} finished games, ${result.imported} imported, ${result.skipped} already stored, ` +
        `${result.rows} rows, ${result.rejected} rejected. New players: ${result.newPlayers.join(', ') || 'none'}.`);
    }
    return result;
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
