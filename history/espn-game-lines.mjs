#!/usr/bin/env node
// Pre-game spread and total, starters and minutes per game, from ESPN (NBA-37). Research input
// for the minutes study; never imported into the box-score store, so it can't change it.
//
//   node history/espn-game-lines.mjs --from 2026-10-20 --to 2026-12-10 --out raw/espn-lines/2026-27.json.gz
//
// ESPN's summary of a finished game keeps the pre-game betting line ("pickcenter": provider,
// spread, over/under, favourite) next to the box score. One scoreboard request per US date and
// one summary request per finished game, about 0.3 s apart. ESPN is free; no OddsPapi request.
// Games already in the output file are skipped, so a rerun only fetches what is missing.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// One finished game's summary -> the compact record the study needs.
export function extractGameLines(summary, gameDate) {
  const competition = summary.header?.competitions?.[0] ?? {};
  const teams = Object.fromEntries((competition.competitors ?? []).map(c => [c.homeAway, {
    id: c.team?.id ?? null, abbr: c.team?.abbreviation ?? null, score: Number.isFinite(Number(c.score)) ? Number(c.score) : null }]));
  const pick = (summary.pickcenter ?? [])[0] ?? null;
  let odds = null;
  if (pick && Number.isFinite(Number(pick.overUnder))) {
    const homeFav = pick.homeTeamOdds?.favorite === true, awayFav = pick.awayTeamOdds?.favorite === true;
    const spread = Number.isFinite(Number(pick.spread)) ? Math.abs(Number(pick.spread)) : null;
    odds = {
      provider: pick.provider?.name ?? null, details: pick.details ?? null, overUnder: Number(pick.overUnder),
      favorite: homeFav ? teams.home?.abbr ?? null : awayFav ? teams.away?.abbr ?? null : null,
      // Home team's spread: negative when the home team is favoured.
      homeSpread: spread === null ? null : homeFav ? -spread : awayFav ? spread : 0
    };
  }
  const players = [];
  for (const team of summary.boxscore?.players ?? []) {
    for (const block of team.statistics ?? []) {
      const minIndex = (block.labels ?? block.names ?? []).findIndex(l => String(l).toUpperCase() === 'MIN');
      for (const a of block.athletes ?? []) {
        const raw = minIndex >= 0 ? a.stats?.[minIndex] : null;
        const minutes = raw !== null && raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : null;
        players.push({ espnId: a.athlete?.id ?? null, name: a.athlete?.displayName ?? null, team: team.team?.abbreviation ?? null,
          starter: a.starter === true, didNotPlay: a.didNotPlay === true, minutes });
      }
    }
  }
  return { eventId: summary.header?.id ?? null, gameDate, home: teams.home ?? null, away: teams.away ?? null,
    completed: competition.status?.type?.completed === true, odds, players };
}

export function datesFrom(from, to) {
  const out = [];
  for (let t = Date.parse(from + 'T00:00:00Z'); t <= Date.parse(to + 'T00:00:00Z'); t += 86400000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

export async function collectGameLines({ from, to, existing = [], fetchImpl = fetch, pauseMs = 300, log = console.log }) {
  const games = new Map(existing.map(g => [String(g.eventId), g]));
  const getJson = async url => {
    for (let attempt = 1; ; attempt++) {
      const response = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(30000) });
      if (response.ok) return response.json();
      if (attempt >= 3) throw new Error(`ESPN returned HTTP ${response.status} for ${url.replace(BASE, '')}.`);
      await sleep(2000 * attempt);
    }
  };
  let fetched = 0;
  for (const date of datesFrom(from, to)) {
    const board = await getJson(`${BASE}/scoreboard?dates=${date.replace(/-/g, '')}`);
    await sleep(pauseMs);
    for (const event of board.events ?? []) {
      if (event.status?.type?.completed !== true || games.has(String(event.id))) continue;
      const summary = await getJson(`${BASE}/summary?event=${encodeURIComponent(event.id)}`);
      games.set(String(event.id), extractGameLines(summary, date));
      fetched++;
      await sleep(pauseMs);
    }
    log(`${date}: ${games.size} games so far`);
  }
  return { games: [...games.values()].sort((a, b) => a.gameDate.localeCompare(b.gameDate) || String(a.eventId).localeCompare(String(b.eventId))), fetched };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { from: { type: 'string' }, to: { type: 'string' }, out: { type: 'string' } } });
  if (!values.from || !values.to || !values.out) { console.error('Usage: --from YYYY-MM-DD --to YYYY-MM-DD --out <file.json.gz>'); process.exit(1); }
  const existing = existsSync(values.out) ? JSON.parse(gunzipSync(readFileSync(values.out)).toString('utf8')).games : [];
  collectGameLines({ from: values.from, to: values.to, existing }).then(({ games, fetched }) => {
    mkdirSync(dirname(values.out), { recursive: true });
    writeFileSync(values.out, gzipSync(Buffer.from(JSON.stringify({ schemaVersion: 1, source: 'ESPN summary (pickcenter + boxscore)', updatedAt: new Date().toISOString(), games }))));
    const withOdds = games.filter(g => g.odds).length;
    console.log(`Fetched ${fetched} new games. File holds ${games.length} games, ${withOdds} with a pre-game line.`);
  }).catch(error => { console.error(error.message); process.exitCode = 1; });
}
