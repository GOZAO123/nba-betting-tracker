// European hockey history from api-sports (Hockey Tracker, NBA-61): one /games request per
// league and season, on the free plan (seasons 2022, 2023 and 2024 = 2022-23 to 2024-25,
// 100 requests a day, at most 10 a minute). Used only by the backtest (backtest-europe.mjs).
//
//   node hockey/backfill-europe.mjs --data <nba-betting-data checkout>
//   (needs API_SPORTS_KEY in the environment; the key is never printed or saved)
//
// Writes raw/hockey/apisports/<league>-<season>.json.gz with slim finished games, including
// the 60-minute score from the period scores. Files already there are not fetched again.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

export const EU_APISPORTS = Object.freeze({ Liiga: 16, DEL: 19, CZ: 10, SK: 91, SHL: 47, ICEHL: 70, DK: 12 });
export const FREE_SEASONS = Object.freeze([2022, 2023, 2024]);

const DECIDED = { FT: 'REG', AOT: 'OT', AP: 'SO' };
const period = (s) => {
  const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(s ?? ''));
  return m ? [Number(m[1]), Number(m[2])] : null;
};

/** One api-sports game → slim finished game, or null (not finished, or scores don't add up). */
export function slimApiSportsGame(g, league) {
  const decidedIn = DECIDED[g?.status?.short];
  if (!decidedIn) return null;
  const h = g?.scores?.home, a = g?.scores?.away;
  if (!Number.isInteger(h) || !Number.isInteger(a)) return null;
  const ps = [g?.periods?.first, g?.periods?.second, g?.periods?.third].map(period);
  if (ps.some((p) => !p)) return null;
  const regHome = ps.reduce((s, p) => s + p[0], 0), regAway = ps.reduce((s, p) => s + p[1], 0);
  // Fail closed on records that contradict themselves.
  if (decidedIn === 'REG' && (regHome !== h || regAway !== a || h === a)) return null;
  if (decidedIn !== 'REG' && (regHome !== regAway || Math.abs(h - a) !== 1)) return null;
  const startMs = Number(g.timestamp) * 1000;
  if (!Number.isFinite(startMs) || !g?.teams?.home?.name || !g?.teams?.away?.name) return null;
  return {
    league, id: `AS-${g.id}`, startMs, season: g?.league?.season ?? null, week: g.week ?? null,
    home: g.teams.home.name, away: g.teams.away.name, homeGoals: h, awayGoals: a, regHome, regAway, decidedIn, status: 'final',
  };
}

async function main() {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' }, max: { type: 'string', default: '30' } } });
  const key = String(process.env.API_SPORTS_KEY ?? '').trim();
  if (!key) { console.log('API_SPORTS_KEY is not set: nothing fetched.'); return; }
  const dir = join(values.data, 'raw', 'hockey', 'apisports');
  mkdirSync(dir, { recursive: true });
  let used = 0;
  const max = Number(values.max);
  for (const [league, id] of Object.entries(EU_APISPORTS)) {
    for (const season of FREE_SEASONS) {
      const file = join(dir, `${league}-${season}.json.gz`);
      if (existsSync(file)) continue;
      if (used >= max) { console.log(`Stopped at ${max} requests; run again tomorrow for the rest.`); return; }
      used++;
      const r = await fetch(`https://v1.hockey.api-sports.io/games?league=${id}&season=${season}`, { headers: { 'x-apisports-key': key } });
      const j = await r.json().catch(() => ({}));
      const errors = j?.errors && Object.keys(j.errors).length ? JSON.stringify(j.errors) : '';
      const raw = Array.isArray(j?.response) ? j.response : [];
      const games = raw.map((g) => slimApiSportsGame(g, league)).filter(Boolean).sort((a, b) => a.startMs - b.startMs);
      console.log(`${league} ${season}: HTTP ${r.status}, ${raw.length} games, ${games.length} finished and consistent${errors ? `, errors ${errors}` : ''}`);
      if (r.ok && !errors && raw.length) writeFileSync(file, gzipSync(JSON.stringify(games)));
      await new Promise((res) => setTimeout(res, 7000));
    }
  }
  console.log(`Done: ${used} api-sports request(s).`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main().catch((e) => { console.error(e.message); process.exitCode = 1; });
