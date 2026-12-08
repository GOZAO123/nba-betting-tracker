#!/usr/bin/env node
// Download season player game logs from NBA.com stats (the LeagueGameLog endpoint
// that nba_api wraps), keep the raw response, and import it into the local store.
//
//   node history/update-history.mjs --season 2024-25 [--season 2025-26] \
//        [--season-type "Regular Season"] [--db data/history.sqlite] [--raw-dir data/raw]
//   node history/update-history.mjs --from-file data/raw/<file>.json   (re-import, no network)
//   node history/update-history.mjs --summary
//
// One request per season and season type. No API key. Waits between requests.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { parseLeagueGameLog, seasonEndingYear } from './nba-stats-gamelog.mjs';
import { openBoxScoreStore, sha256 } from './box-score-store.mjs';

export const SOURCE = 'stats.nba.com/leaguegamelog';
const ENDPOINT = 'https://stats.nba.com/stats/leaguegamelog';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nba.com/',
  Origin: 'https://www.nba.com'
};

export function gameLogUrl(season, seasonType) {
  const params = new URLSearchParams({
    Counter: '0', DateFrom: '', DateTo: '', Direction: 'ASC', LeagueID: '00',
    PlayerOrTeam: 'P', Season: season, SeasonType: seasonType, Sorter: 'DATE'
  });
  return `${ENDPOINT}?${params}`;
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function fetchGameLog(season, seasonType, { fetchImpl = fetch, attempts = 3, waitMs = 5000 } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(gameLogUrl(season, seasonType), {
        headers: HEADERS, signal: AbortSignal.timeout(60000)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const raw = new Uint8Array(await response.arrayBuffer());
      JSON.parse(new TextDecoder().decode(raw));
      return { raw, fetchedAt: new Date().toISOString() };
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(waitMs * attempt);
    }
  }
  throw new Error(`Could not fetch ${season} ${seasonType}: ${lastError?.message}`);
}

export function importRaw(store, { raw, fetchedAt, rawPath }) {
  const parsed = parseLeagueGameLog(JSON.parse(new TextDecoder().decode(raw)));
  return store.importGameLog({ parsed, raw, source: SOURCE, fetchedAt, rawPath });
}

function rawFileName(season, seasonType, fetchedAt) {
  return `leaguegamelog-P-${season}-${seasonType.replace(/\s+/g, '_')}-${fetchedAt.replace(/[:.]/g, '-')}.json`;
}

export async function run(argv, { fetchImpl = fetch, log = console.log, waitMs = 3000 } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      season: { type: 'string', multiple: true, default: [] },
      'season-type': { type: 'string', default: 'Regular Season' },
      db: { type: 'string', default: 'data/history.sqlite' },
      'raw-dir': { type: 'string', default: 'data/raw' },
      'from-file': { type: 'string', multiple: true, default: [] },
      'fetched-at': { type: 'string' },
      summary: { type: 'boolean', default: false }
    }
  });
  for (const season of values.season) {
    if (!seasonEndingYear(season)) throw new Error(`Season must look like 2024-25, got ${season}.`);
  }
  mkdirSync(dirname(values.db), { recursive: true });
  const store = openBoxScoreStore(values.db);
  const results = [];
  try {
    for (const [index, season] of values.season.entries()) {
      if (index > 0) await sleep(waitMs);
      const seasonType = values['season-type'];
      const { raw, fetchedAt } = await fetchGameLog(season, seasonType, { fetchImpl });
      mkdirSync(values['raw-dir'], { recursive: true });
      const rawPath = join(values['raw-dir'], rawFileName(season, seasonType, fetchedAt));
      writeFileSync(rawPath, raw);
      const result = importRaw(store, { raw, fetchedAt, rawPath });
      results.push({ season, seasonType, rawPath, sha256: sha256(raw), ...result });
    }
    for (const file of values['from-file']) {
      const raw = new Uint8Array(readFileSync(file));
      const stamp = /-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.json$/.exec(basename(file));
      const fetchedAt = values['fetched-at'] ??
        (stamp ? stamp[1].replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/, 'T$1:$2:$3.$4Z') : null);
      if (!fetchedAt) throw new Error(`Pass --fetched-at for ${file}.`);
      results.push({ file, ...importRaw(store, { raw, fetchedAt, rawPath: file }) });
    }
    const report = { imports: results, summary: store.summary(), incompleteGames: store.incompleteGames().length };
    log(JSON.stringify(report, null, 2));
    return report;
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  run(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
