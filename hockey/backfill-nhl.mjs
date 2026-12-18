#!/usr/bin/env node
// NHL history backfill for the backtest (Hockey Tracker, NBA-52/53).
//
//   node code/hockey/backfill-nhl.mjs --data . [--minutes 40]
//
// Writes, in the data repo, raw/hockey/NHL/:
//   season-<yyyyyyyy>.json.gz    every regular-season and playoff game (weekly schedule)
//   goalies-<yyyyyyyy>.json.gz   per game: each team's goalies from the box score
//                                (who started, time on ice, shots, saves, goals against)
//   moneypuck-all-teams.csv.gz   MoneyPuck game-level team data incl. expected goals
//                                (free for non-commercial use; credit MoneyPuck.com)
// Resumable: games already in goalies-*.json.gz are not fetched again, and the run stops
// cleanly after --minutes so the next run carries on. Polite pace (~2 requests a second).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fetchNhlRange, getJson } from './sources.mjs';

const SEASONS = [
  ['20222023', '2022-10-01', '2023-06-30'],
  ['20232024', '2023-10-01', '2024-06-30'],
  ['20242025', '2024-10-01', '2025-06-30'],
  ['20252026', '2025-10-01', '2026-06-30'],
];
const MONEYPUCK_URLS = [
  'https://moneypuck.com/moneypuck/playerData/careers/gameByGame/all_teams.csv',
];

const readGz = (f, fallback) => (existsSync(f) ? JSON.parse(gunzipSync(readFileSync(f)).toString('utf8')) : fallback);
const writeGz = (f, v) => writeFileSync(f, gzipSync(JSON.stringify(v)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function goaliesFromBoxscore(box) {
  const side = (t) => (box?.playerByGameStats?.[t]?.goalies ?? []).map((g) => ({
    id: g.playerId, name: g.name?.default ?? null, starter: g.starter ?? null, toi: g.toi ?? null,
    shotsAgainst: g.shotsAgainst ?? null, saves: g.saves ?? null, goalsAgainst: g.goalsAgainst ?? null,
  }));
  return { home: side('homeTeam'), away: side('awayTeam'), homeSog: box?.homeTeam?.sog ?? null, awaySog: box?.awayTeam?.sog ?? null };
}

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' }, minutes: { type: 'string', default: '40' } } });
  const dir = join(values.data, 'raw', 'hockey', 'NHL');
  mkdirSync(dir, { recursive: true });
  const deadline = Date.now() + Number(values.minutes) * 60_000;

  // MoneyPuck (one file, once)
  const mp = join(dir, 'moneypuck-all-teams.csv.gz');
  if (!existsSync(mp)) {
    for (const url of MONEYPUCK_URLS) {
      try {
        const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (personal research; low volume)' } });
        const text = r.ok ? await r.text() : '';
        console.log(`MoneyPuck ${url}: HTTP ${r.status}, ${text.length} bytes`);
        if (r.ok && (text.startsWith('team,') || text.includes('xGoalsFor'))) { writeFileSync(mp, gzipSync(text)); break; }
      } catch (e) { console.log(`MoneyPuck ${url}: ${e.message}`); }
    }
  }

  for (const [season, from, to] of SEASONS) {
    const sf = join(dir, `season-${season}.json.gz`);
    let games = readGz(sf, null);
    if (!games) {
      games = await fetchNhlRange(from, to);
      writeGz(sf, games);
      console.log(`${season}: schedule ${games.length} games`);
    }
    const gf = join(dir, `goalies-${season}.json.gz`);
    const goalies = readGz(gf, {});
    const todo = games.filter((g) => g.status === 'final' && !goalies[g.id]);
    let done = 0;
    for (const g of todo) {
      if (Date.now() > deadline) break;
      try {
        goalies[g.id] = goaliesFromBoxscore(await getJson(`https://api-web.nhle.com/v1/gamecenter/${g.id.replace('NHL-', '')}/boxscore`));
        done++;
      } catch (e) { console.log(`${g.id}: ${e.message}`); }
      if (done % 200 === 0) writeGz(gf, goalies);
      await sleep(450);
    }
    writeGz(gf, goalies);
    console.log(`${season}: goalies for ${Object.keys(goalies).length}/${games.filter((g) => g.status === 'final').length} finished games (+${done} this run)`);
    if (Date.now() > deadline) { console.log('Time limit reached; the next run continues.'); break; }
  }
}

if (process.argv[1]?.endsWith('backfill-nhl.mjs')) main().catch((e) => { console.error(e); process.exit(1); });
