#!/usr/bin/env node
// Hockey daily run (Hockey Tracker, NBA-50..54), for GitHub Actions in the private data repo.
//
//   node code/hockey/daily-run.mjs --data .
//
// Leagues: NHL, Liiga, DEL (free public sources, no keys, no bookmaker requests).
// Each run:
//   1. fetches the current season of each league (past seasons are fetched once and kept
//      gzipped in raw/hockey/<league>/);
//   2. fits hockey-poisson-v0 per league on finished games before now (regulation goals);
//   3. freezes a forecast for every game of today's slate (06:00 Lisbon rollover) that has
//      not started yet and is not frozen yet: tracking/hockey/forecasts-<day>.json.
//      A frozen forecast is never changed;
//   4. settles frozen forecasts against final scores and writes tracking/hockey/results.md
//      and tracking/hockey/today.md.
// Tracking only. Untested model: no edge is claimed until tracking shows one.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { fetchNhlRange, fetchLiigaSeason, fetchDelSeason, fetchCzSeason, fetchEspSeason, fetchShlSeason, fetchNlaSeason } from './sources.mjs';
import { fitModel, predictGame, regulationScore, MODEL_VERSION, NHL_V1, EU_V1 } from './poisson-model.mjs';
import { parseCsv, moneypuckXg } from './backtest.mjs';
import { accessToken } from '../cloud/google-auth.mjs';
import { firestore } from '../cloud/firestore-rest.mjs';
import { copyHockeyOdds } from './odds-copy.mjs';
import { loadDayFixtures, loadAllFixtures, matchFixtures, marginFree, closingOdds, loadClosing } from './prices.mjs';
import { writeLateMoves, priceAt, CHECKPOINTS } from './late-moves.mjs';
import { notifyOnce } from '../cloud/notify.mjs';
import { settle } from './settle.mjs';
import { gameLines, trackingOf, HL_RULE } from './lines.mjs';
import { updateTasr, tasrGames, parseOfficial, checkOfficial, skGames, skLeagueGames, OFFICIAL_PAGES } from './sk-tasr.mjs';
import { curlText } from './sources.mjs';
import { updateLogos } from './logos.mjs';

export const TOTAL_LINES = [4.5, 5.5, 6.5];
const DAY_MS = 86_400_000;

// ---------- time helpers (Europe/Lisbon, 24h, 06:00 rollover) ----------
const lisbonParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
}).formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
export const lisbonTime = (ms) => { const p = lisbonParts(ms); return `${p.hour}:${p.minute}`; };
export function slateDay(ms) {
  const p = lisbonParts(ms);
  const d = new Date(Date.UTC(+p.year, +p.month - 1, +p.day));
  if (+p.hour < 6) d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

// ---------- storage ----------
const readJson = (f, fallback) => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : fallback);
const writeJson = (f, v) => writeFileSync(f, JSON.stringify(v, null, 1) + '\n');
const readGz = (f) => JSON.parse(gunzipSync(readFileSync(f)).toString('utf8'));
const writeGz = (f, v) => writeFileSync(f, gzipSync(JSON.stringify(v)));

async function cachedOnce(file, fetcher) {
  if (existsSync(file)) return readGz(file);
  const games = await fetcher();
  writeGz(file, games);
  return games;
}

// MoneyPuck game-level expected goals (free for non-commercial use; credit MoneyPuck.com).
// Downloaded at most once a day; only "all situations" rows of the last two seasons are kept.
const MONEYPUCK_URL = 'https://moneypuck.com/moneypuck/playerData/careers/gameByGame/all_teams.csv';
export function slimMoneypuck(text, minSeason) {
  const lines = text.split(/\r?\n/);
  const keep = [lines[0]];
  const head = lines[0].split(','), si = head.indexOf('season'), sit = head.indexOf('situation');
  for (let i = 1; i < lines.length; i++) {
    if (!lines[i].includes(',all,')) continue;
    const v = lines[i].split(',');
    if (v[sit] === 'all' && Number(v[si]) >= minSeason) keep.push(lines[i]);
  }
  return moneypuckXg(parseCsv(keep.join('\n')));
}

async function loadNhlXg(dir, now, log) {
  const file = join(dir, 'xg-live.json.gz');
  const today = slateDay(now);
  const cached = existsSync(file) ? readGz(file) : null;
  if (cached?.day === today) return new Map(Object.entries(cached.xg));
  try {
    const r = await fetch(MONEYPUCK_URL, { headers: { 'user-agent': 'Mozilla/5.0 (personal research; low volume)' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const xg = slimMoneypuck(await r.text(), 2025);
    writeGz(file, { day: today, xg: Object.fromEntries(xg) });
    log(`NHL: MoneyPuck expected goals for ${xg.size} games`);
    return xg;
  } catch (e) {
    log(`NHL: MoneyPuck not updated (${e.message}); using ${cached ? `the copy from ${cached.day}` : 'goals only'}`);
    return cached ? new Map(Object.entries(cached.xg)) : new Map();
  }
}

export { settle };
export const LEAGUES = Object.freeze(['NHL', 'Liiga', 'DEL', 'CZ', 'SHL', 'ICEHL', 'DK', 'SK', 'NLA']);
export const SK_BACKFILL_TO = Date.parse('2025-09-01T00:00:00Z'); // 2025-26 and 2026-27 seasons

/** Slovak Extraliga: TASR results (cached, see sk-tasr.mjs) + Betano fixtures as the schedule. */
async function loadSk(dir, now, log, { backfill = false } = {}) {
  const file = join(dir, 'tasr.json.gz');
  let cache = existsSync(file) ? readGz(file) : null;
  // While the one-time back-fill workflow is filling the cache, the daily run only reads it.
  if (backfill || cache?.backfillDone) {
    cache = await updateTasr(cache ?? {}, { now, backfillTo: SK_BACKFILL_TO, budgetMs: backfill ? 100 * 60_000 : 0, log, save: (c) => writeGz(file, c) });
    writeGz(file, cache);
  } else log('SK: waiting for the one-time TASR back-fill; using the cache as it is');
  const games = skLeagueGames(tasrGames(cache?.results ?? []));
  let official = [];
  for (const url of OFFICIAL_PAGES) {
    try { official = official.concat(parseOfficial(await curlText(url))); } catch (e) { log(`SK: official page not read (${e.message})`); }
  }
  const { checked, disagree } = checkOfficial(games, official);
  log(`SK: ${games.length} TASR games; official club pages checked ${checked}, disagreed ${disagree}`);
  return skGames(games, loadAllFixtures(join(dir, '..', '..', '..'), 'SK'), now);
}

// The last saved games of a league (past seasons + current), for a run where its site fails.
function loadSaved(league, rawDir) {
  const dir = join(rawDir, league);
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir).filter((f) => /^(season-.*|current)\.json\.gz$/.test(f));
  try { return files.flatMap((f) => readGz(join(dir, f))).filter((g) => g && g.id); } catch { return []; }
}

async function loadLeague(league, rawDir, now, log) {
  const dir = join(rawDir, league);
  mkdirSync(dir, { recursive: true });
  const today = new Date(now).toISOString().slice(0, 10);
  const soon = new Date(now + 3 * DAY_MS).toISOString().slice(0, 10);
  let past = [], current = [];
  if (league === 'NHL') {
    past = await cachedOnce(join(dir, 'season-20252026.json.gz'), () => fetchNhlRange('2025-10-01', '2026-06-30'));
    current = await fetchNhlRange('2026-10-01', soon);
  } else if (league === 'Liiga') {
    past = await cachedOnce(join(dir, 'season-2026.json.gz'), () => fetchLiigaSeason(2026));
    current = await fetchLiigaSeason(2027);
  } else if (league === 'DEL') {
    current = await fetchDelSeason();
  } else if (league === 'CZ') {
    past = await cachedOnce(join(dir, 'season-2025.json.gz'), () => fetchCzSeason(2025));
    current = await fetchCzSeason(2026);
  } else if (league === 'ICEHL' || league === 'DK') {
    past = await cachedOnce(join(dir, 'season-2025.json.gz'), () => fetchEspSeason(league, 2025));
    current = await fetchEspSeason(league, 2026);
  } else if (league === 'SK') {
    return loadSk(dir, now, log);
  } else if (league === 'SHL') {
    past = await cachedOnce(join(dir, 'season-2025.json.gz'), () => fetchShlSeason(2025));
    current = await fetchShlSeason(2026);
  } else if (league === 'NLA') {
    // Two finished seasons from nationalleague.ch, cached once; the current season every run.
    past = [
      ...await cachedOnce(join(dir, 'season-2024.json.gz'), () => fetchNlaSeason(2024)),
      ...await cachedOnce(join(dir, 'season-2025.json.gz'), () => fetchNlaSeason(2025)),
    ];
    current = await fetchNlaSeason(2026);
  }
  writeGz(join(dir, 'current.json.gz'), current);
  log(`${league}: ${past.length} past + ${current.length} current-season games (to ${today})`);
  const all = [...past, ...current];
  if (league === 'NHL') {
    const xg = await loadNhlXg(dir, now, log);
    for (const g of all) {
      const x = xg.get(g.id);
      g.xgHome = x?.[g.home]?.xgf ?? null;
      g.xgAway = x?.[g.away]?.xgf ?? null;
    }
  }
  return all;
}

// ---------- forecasts ----------
function baselineFor(model) {
  // League-average game: no team ratings, same home ice.
  return predictGame({ ...model, att: { H: 0, A: 0 }, def: { H: 0, A: 0 } }, 'H', 'A', TOTAL_LINES);
}

export function freezeForecasts({ games, models, now, existing }) {
  const day = slateDay(now);
  const frozen = new Map((existing ?? []).map((f) => [f.id, f]));
  const added = [];
  for (const g of games) {
    if (g.status !== 'scheduled' || !(g.startMs > now + 5 * 60_000)) continue;
    if (slateDay(g.startMs) !== day || frozen.has(g.id)) continue;
    if (g.league === 'DEL' && !g.startTimeKnown) continue;
    const model = models[g.league];
    if (!model) continue;   // league only from its saved copy this run: no new forecasts from stale data
    // Back-to-back (NHL v1): a team that played within the last ~day and a half.
    const tired = (team) => games.some((x) => x.league === g.league && x.id !== g.id && (x.home === team || x.away === team)
      && x.startMs < g.startMs && g.startMs - x.startMs < 1.6 * DAY_MS);
    const b2b = model.b2b ? { home: tired(g.home), away: tired(g.away) } : { home: false, away: false };
    const k = model.b2b ?? 0;
    const adjust = { home: (b2b.home ? -k : 0) + (b2b.away ? k : 0), away: (b2b.away ? -k : 0) + (b2b.home ? k : 0) };
    const p = predictGame(model, g.home, g.away, TOTAL_LINES, adjust);
    if (!p) continue;
    const f = {
      id: g.id, league: g.league, slateDay: day, start: new Date(g.startMs).toISOString(),
      home: g.home, away: g.away, homeName: g.homeName ?? null, awayName: g.awayName ?? null, model: model.version ?? MODEL_VERSION, backToBack: b2b, frozenAt: new Date(now).toISOString(),
      trainedOnGames: model.games, expectedGoals: p.expectedGoals, regulation: p.regulation, over: p.over,
      baseline: baselineFor(model),
    };
    frozen.set(g.id, f);
    added.push(f);
  }
  return { day, forecasts: [...frozen.values()].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id)), added };
}


// ---------- reports ----------
const pct = (p) => `${(100 * p).toFixed(0)}%`;
const fair = (p) => (p > 0 ? (1 / p).toFixed(2) : '–');

export function todayMarkdown(day, forecasts, gamesById) {
  const lines = [`# Hockey forecasts, slate ${day}`, '',
    `Models: NHL ${NHL_V1.version} (backtested), European leagues ${EU_V1.version} (backtested). Regulation time (60 min), the way Betano and bwin.pt settle 1X2 and total goals.`,
    '**Edge unproven: tracking only, never picks.** Fair odds = 1 / model probability, with no bookmaker margin.', ''];
  const leagues = [...new Set(forecasts.map((f) => f.league))];
  if (!forecasts.length) lines.push('No games frozen for this slate yet.');
  for (const lg of leagues) {
    lines.push(`## ${lg}`, '', '| Lisbon | Game | 1 | X | 2 | fair 1 / X / 2 | xG total | Over 5.5 | Result (60 min) |', '|---|---|---|---|---|---|---|---|---|');
    for (const f of forecasts.filter((x) => x.league === lg)) {
      const g = gamesById.get(f.id);
      const s = settle(f, g);
      const res = s.state === 'settled' ? `${s.regulation.home}–${s.regulation.away}` : s.state;
      lines.push(`| ${lisbonTime(Date.parse(f.start))} | ${f.home} – ${f.away} | ${pct(f.regulation.home)} | ${pct(f.regulation.draw)} | ${pct(f.regulation.away)} | ${fair(f.regulation.home)} / ${fair(f.regulation.draw)} / ${fair(f.regulation.away)} | ${f.expectedGoals.total.toFixed(2)} | ${pct(f.over[5.5])} | ${res} |`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export function resultsMarkdown(allForecasts, gamesById) {
  const rows = allForecasts.map((f) => ({ f, s: settle(f, gamesById.get(f.id)) }));
  const settled = rows.filter((r) => r.s.state === 'settled');
  const lines = ['# Hockey tracking results', '',
    `Prospective: forecasts frozen before puck drop, never changed. Models ${NHL_V1.version} (NHL) and ${EU_V1.version} (Europe; earlier forecasts ${MODEL_VERSION}) vs a league-average baseline (same goals rate and home ice, no team ratings). Lower log loss / Brier is better. Small samples prove nothing.`, '',
    `Frozen: ${rows.length}. Settled: ${settled.length}. Pending: ${rows.filter((r) => r.s.state === 'pending').length}. Void: ${rows.filter((r) => r.s.state === 'void').length}.`, ''];
  const groups = [['All', settled], ...[...new Set(settled.map((r) => r.f.league))].map((lg) => [lg, settled.filter((r) => r.f.league === lg)])];
  lines.push('| Group | Games | Log loss model | Log loss baseline | Brier model | Brier baseline | Draws (60 min) | Over 5.5 hit rate vs avg forecast |', '|---|---|---|---|---|---|---|---|');
  for (const [name, rs] of groups) {
    if (!rs.length) continue;
    const avg = (fn) => rs.reduce((s, r) => s + fn(r), 0) / rs.length;
    lines.push(`| ${name} | ${rs.length} | ${avg((r) => r.s.model.logLoss).toFixed(3)} | ${avg((r) => r.s.baseline.logLoss).toFixed(3)} | ${avg((r) => r.s.model.brier).toFixed(3)} | ${avg((r) => r.s.baseline.brier).toFixed(3)} | ${rs.filter((r) => r.s.outcome === 'draw').length} | ${pct(avg((r) => (r.s.total > 5.5 ? 1 : 0)))} vs ${pct(avg((r) => r.f.over[5.5]))} |`);
  }
  return lines.join('\n') + '\n';
}

// ---------- app document (users/{uid}/researchBoards/hockey, read-only in the app) ----------
const r3 = (x) => Math.round(x * 1000) / 1000;

export function summaryOf(forecasts, gamesById, prices = {}) {
  const groups = {};
  for (const f of forecasts) {
    const s = settle(f, gamesById.get(f.id));
    if (s.state !== 'settled') continue;
    for (const key of ['All', f.league]) {
      const g = (groups[key] ??= { n: 0, llModel: 0, llBase: 0, brModel: 0, brBase: 0, draws: 0, over55: 0, predOver55: 0, nBook: 0, llBook: 0, llModelB: 0 });
      g.n++; g.llModel += s.model.logLoss; g.llBase += s.baseline.logLoss; g.brModel += s.model.brier; g.brBase += s.baseline.brier;
      const book = marginFree(prices?.[f.id]?.odds);
      if (book) { g.nBook++; g.llBook += -Math.log(Math.max(book[s.outcome], 1e-12)); g.llModelB += s.model.logLoss; }
      g.draws += s.outcome === 'draw' ? 1 : 0; g.over55 += s.total > 5.5 ? 1 : 0; g.predOver55 += f.over[5.5];
    }
  }
  return Object.entries(groups).map(([group, g]) => ({
    group, n: g.n, llModel: r3(g.llModel / g.n), llBase: r3(g.llBase / g.n), brModel: r3(g.brModel / g.n), brBase: r3(g.brBase / g.n),
    draws: g.draws, over55: r3(g.over55 / g.n), predOver55: r3(g.predOver55 / g.n),
    nBook: g.nBook, llBook: g.nBook ? r3(g.llBook / g.nBook) : null, llModelB: g.nBook ? r3(g.llModelB / g.nBook) : null,
  })).sort((a, b) => (a.group === 'All' ? -1 : b.group === 'All' ? 1 : a.group.localeCompare(b.group)));
}

// Price trail for the card's mini-chart (owner, 20 Dec): Betano's 1X2 prices at the 12:00
// snapshot, 120/60/30/15/5 minutes before face-off and the close, from the free price history
// (available the morning after). null where no active price.
const TRAIL_PATHS = { p1: ['153', '153'], px: ['153', '154'], p2: ['153', '155'] };
export function trailOf(f, price, dataDir) {
  if (!dataDir || !price?.fixtureId || price.afterStart) return null;
  const h = loadClosing(dataDir, price.fixtureId), start = Date.parse(f.start), taken = Date.parse(price.takenAt ?? '');
  if (!h || !Number.isFinite(start) || !(taken < start)) return null;
  const times = [taken, ...CHECKPOINTS.map((m) => start - m * 60_000 - (m === 0 ? 1 : 0))];
  const out = {};
  for (const [k, [m, o]] of Object.entries(TRAIL_PATHS)) out[k] = times.map((t) => priceAt(h?.markets?.[m]?.outcomes?.[o]?.players?.['0'], t));
  return Object.values(out).some((xs) => xs.filter((x) => x !== null).length >= 2) ? out : null;
}

/** Today's hockey notice, or null: highlights in today's priced games that have not started. */
export function hockeyNotice(allForecasts, prices, now) {
  const day = slateDay(now);
  const games = allForecasts.filter((f) => f.slateDay === day && Date.parse(f.start) > now && prices[f.id]);
  const hl = games.map((f) => ({ f, n: gameLines(f, prices[f.id], undefined).lines.filter((l) => l.hl).length })).filter((x) => x.n > 0);
  const n = hl.reduce((t, x) => t + x.n, 0);
  if (!n) return null;
  const first = Math.min(...hl.map((x) => Date.parse(x.f.start)));
  const hhmm = new Date(first).toLocaleTimeString('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit', hour12: false });
  const leagues = [...new Set(hl.map((x) => x.f.league))].join(', ');
  return { day, title: `🏒 ${n} hockey highlight${n === 1 ? '' : 's'} today`, body: `First at ${hhmm} Lisbon (${leagues}). Betano prices from 12:00. Research candidates, not proven bets.` };
}

export function appDocument(allForecasts, gamesById, now, keepDays = 14, prices = {}, logos = {}, { dataDir = null } = {}) {
  const days = [...new Set(allForecasts.map((f) => f.slateDay))].sort().reverse().slice(0, keepDays);
  // Team logos for the cards: only the teams on the days shown ("League|Team": url).
  const shown = allForecasts.filter((f) => days.includes(f.slateDay));
  const teamLogos = Object.fromEntries(shown.flatMap((f) => [`${f.league}|${f.home}`, `${f.league}|${f.away}`]).filter((k) => logos[k]).map((k) => [k, logos[k]]));
  return {
    schemaVersion: 1,
    updatedAt: new Date(now).toISOString(),
    model: `${NHL_V1.version} (NHL), ${EU_V1.version} (Liiga, DEL, CZ, SHL, ICEHL, DK, SK, NLA)`,
    leagues: LEAGUES,
    bookmaker: 'Betano (OddsPapi, 12:00 Lisbon)',
    hlRule: { ...HL_RULE, text: 'Value of at least +3% at Betano (model chance × price − 1); at most one 1X2 and one total-goals highlight per game.' },
    summary: summaryOf(allForecasts, gamesById, prices),
    logos: teamLogos,
    ...trackingOf(allForecasts, gamesById, prices),
    days: days.map((day) => ({
      day,
      games: allForecasts.filter((f) => f.slateDay === day).map((f) => {
        const s = settle(f, gamesById.get(f.id));
        return {
          league: f.league, start: f.start, home: f.home, away: f.away,
          // Full team names where the short name is an abbreviation (NHL: BOS → Boston Bruins).
          ...(gamesById.get(f.id)?.homeName && gamesById.get(f.id).homeName !== f.home ? { hn: gamesById.get(f.id).homeName, an: gamesById.get(f.id).awayName ?? null } : {}),
          p1: r3(f.regulation.home), px: r3(f.regulation.draw), p2: r3(f.regulation.away),
          xg: r3(f.expectedGoals.total), o45: r3(f.over[4.5]), o55: r3(f.over[5.5]), o65: r3(f.over[6.5]),
          state: s.state,
          ...(prices[f.id] ? { book: prices[f.id].odds } : {}), ...(prices[f.id]?.afterStart ? { bookLate: 1 } : {}),
          ...((t) => (t ? { tr: t } : {}))(trailOf(f, prices[f.id], dataDir)),
          lines: gameLines(f, prices[f.id], gamesById.get(f.id)).lines,
          ...(s.state === 'settled' ? { rh: s.regulation.home, ra: s.regulation.away, outcome: s.outcome } : {}),
        };
      }),
    })),
  };
}

export async function writeAppDocument(doc, serviceAccount, { fetchImpl = fetch } = {}) {
  const db = firestore(await accessToken(serviceAccount, { fetchImpl }), { fetchImpl });
  const uids = await db.listIds('users');
  if (uids.length !== 1) throw new Error(`Expected exactly one app user, found ${uids.length}. Nothing written.`);
  await db.set(`users/${uids[0]}/researchBoards/hockey`, doc);
}

// ---------- main ----------
export async function run({ data, now = Date.now(), leagues = LEAGUES, log = console.log, serviceAccount = null, apiSportsKey = '' }) {
  const rawDir = join(data, 'raw', 'hockey');
  const trackDir = join(data, 'tracking', 'hockey');
  mkdirSync(trackDir, { recursive: true });
  // Betano snapshots first: the Slovak schedule comes from them.
  if (serviceAccount) {
    try {
      const db = firestore(await accessToken(serviceAccount));
      const back = [0, 1, 2, 3].map((d) => slateDay(now - d * DAY_MS));
      await copyHockeyOdds(db, data, back, log);
    } catch (e) { log(`Odds: not copied (${e.message}).`); }
  }
  const allGames = [];
  const models = {};
  for (const lg of leagues) {
    try {
      const games = await loadLeague(lg, rawDir, now, log);
      allGames.push(...games);
      models[lg] = lg === 'NHL' ? { ...fitModel(games, now, NHL_V1), b2b: NHL_V1.b2b } : { ...fitModel(games, now, EU_V1), totalsTeamEffect: EU_V1.totalsTeamEffect, drawRecal: EU_V1.drawRecal };
      log(`${lg}: model ${models[lg].ok ? `fitted on ${models[lg].games} games, home ice ${models[lg].home.toFixed(3)}` : `not fitted (${models[lg].reason})`}`);
    } catch (e) {
      // A site that refuses one run (26 Dec 2026: hokej.cz answered 403 to the owner's PC) must not
      // hide that league's frozen forecasts and settled results: use the last saved copy, no new games.
      const saved = loadSaved(lg, rawDir);
      if (saved.length) {
        allGames.push(...saved);
        log(`${lg}: site failed (${e.message}); used the last saved copy (${saved.length} games), no new results this run`);
      } else log(`${lg}: skipped this run (${e.message})`);
    }
  }
  const gamesById = new Map(allGames.map((g) => [g.id, g]));
  // Team logos (owner, 20 Dec): from the NHL and SHL schedules, api-sports for the other leagues.
  let logos = {};
  try {
    const logoFile = join(trackDir, 'team-logos.json');
    const res = await updateLogos({ saved: readJson(logoFile, null), games: allGames, now, apiKey: apiSportsKey, log });
    if (res.changed) writeJson(logoFile, res.file);
    logos = res.forApp;
  } catch (e) { log(`Logos: not updated (${e.message}).`); }
  const day = slateDay(now);
  const file = join(trackDir, `forecasts-${day}.json`);
  const { forecasts, added } = freezeForecasts({ games: allGames, models, now, existing: readJson(file, []) });
  if (forecasts.length) writeJson(file, forecasts);
  log(`Slate ${day}: ${added.length} new forecasts frozen, ${forecasts.length} in total.`);
  writeFileSync(join(trackDir, 'today.md'), todayMarkdown(day, forecasts, gamesById) + '\n');
  const all = readdirSync(trackDir).filter((f) => /^forecasts-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()
    .flatMap((f) => readJson(join(trackDir, f), []));
  writeFileSync(join(trackDir, 'results.md'), resultsMarkdown(all, gamesById));
  // Betano prices matched to frozen forecasts, one file per slate day (first match kept).
  const prices = {};
  for (const f of readdirSync(trackDir).filter((x) => /^forecasts-\d{4}-\d{2}-\d{2}\.json$/.test(x))) {
    const d = f.slice(10, 20);
    const pf = join(trackDir, `prices-${d}.json`);
    const known = readJson(pf, {});
    const fixtures = loadDayFixtures(data, d);
    // When the day's snapshot was taken: a price only counts for a game that started after it.
    const takenAt = ['', '-B'].map((x) => readJson(join(data, 'raw', 'hockey', 'odds', `snapshot-${d}${x}.meta.json`), {}).takenAt)
      .filter(Boolean).sort().at(-1);
    let changed = 0;
    for (const x of Object.values(known)) if (!x.source && !x.takenAt && takenAt) { x.takenAt = takenAt; changed++; }
    const starts = new Map(readJson(join(trackDir, f), []).map((x) => [x.id, Date.parse(x.start)]));
    if (fixtures.length) {
      const matched = matchFixtures(readJson(join(trackDir, f), []), fixtures);
      let added = 0;
      // A price found for the first time after face-off (e.g. after a name fix) is kept for
      // information only (afterStart): shown on the card, never a highlight or counted in tracking.
      for (const [id, x] of matched) if (!known[id] && !(starts.get(id) > now)) {
        known[id] = { fixtureId: x.fixtureId, odds: x.odds, oddsHome: x.home, oddsAway: x.away, ...(takenAt ? { takenAt } : {}), afterStart: new Date(now).toISOString() };
        added++;
      }
      for (const [id, x] of matched) if (!known[id] && starts.get(id) > now) { known[id] = { fixtureId: x.fixtureId, odds: x.odds, oddsHome: x.home, oddsAway: x.away, ...(takenAt ? { takenAt } : {}) }; added++; }
      if (added) log(`Prices ${d}: ${matched.size} of ${fixtures.length} Betano games matched (${added} new).`);
      changed += added;
    }
    // Closing prices (NBA-65): Betano's last price before face-off, once the history is stored.
    let closed = 0;
    for (const [id, x] of Object.entries(known)) {
      if (x.close || !x.fixtureId || !starts.has(id)) continue;
      const c = closingOdds(loadClosing(data, x.fixtureId), starts.get(id));
      if (c) { x.close = c; closed++; }
    }
    if (closed) log(`Prices ${d}: closing prices for ${closed} game(s).`);
    changed += closed;
    if (changed) writeJson(pf, known);
    Object.assign(prices, known);
  }
  // Late price moves before face-off (NBA-67): study report only, never changes the board.
  try { log(`Late moves: ${writeLateMoves(data, trackDir, { now })} game(s) with a price history.`); } catch (e) { log(`Late moves: report skipped (${e.message}).`); }
  if (serviceAccount) {
    try {
      await writeAppDocument(appDocument(all, gamesById, now, 14, prices, logos, { dataDir: data }), serviceAccount);
      log('App: hockey board written.');
    } catch (e) { log(`App: hockey board not written (${e.message}).`); }
    // Push notification (owner, 20 Dec): once a day, when today's 12:00 prices give at least one
    // highlight in a game that has not started yet.
    try {
      const msg = hockeyNotice(all, prices, now);
      if (msg) {
        const r = await notifyOnce({ serviceAccount, kind: 'hockey', day: msg.day, title: msg.title, body: msg.body, stateFile: join(trackDir, 'notify.json'), log });
        log(`Notify: hockey ${r.reason}${r.sent ? ` (${r.sent})` : ''}.`);
      }
    } catch (e) { log(`Notify: hockey not sent (${e.message}).`); }
  }
  return { day, added: added.length, total: forecasts.length };
}

/** One-time Slovak back-fill (hockey-sk-backfill.yml): fills raw/hockey/SK/tasr.json.gz. */
export async function skBackfill({ data, now = Date.now(), log = console.log }) {
  const dir = join(data, 'raw', 'hockey', 'SK');
  mkdirSync(dir, { recursive: true });
  const games = await loadSk(dir, now, log, { backfill: true });
  log(`SK: ${games.filter((g) => g.status === 'final').length} settled games, ${games.filter((g) => g.status === 'other').length} not usable`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' }, 'sk-backfill': { type: 'boolean', default: false } } });
  if (values['sk-backfill']) {
    skBackfill({ data: values.data }).catch((e) => { console.error(e); process.exit(1); });
  } else {
  const key = process.env.FIREBASE_SERVICE_ACCOUNT;
  run({ data: values.data, serviceAccount: key ? JSON.parse(key) : null, apiSportsKey: String(process.env.API_SPORTS_KEY ?? '').trim() }).catch((e) => { console.error(e); process.exit(1); });
  }
}
