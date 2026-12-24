#!/usr/bin/env node
// The automatic daily run (NBA-26), for GitHub Actions in the private data repo.
//
//   node code/cloud/daily-run.mjs --data . --work /tmp/nba-run
//
// The private repo keeps only compressed inputs and frozen decisions:
//   raw/nba/leaguegamelog-*.json.gz       NBA.com seasons, seeded once from the PC
//   raw/espn/<US date>/espn-summary-<id>.json.gz   ESPN box scores added by this run
//   tracking/decisions-<slate day>.json   frozen boards (never rewritten), results.md
//   state.json                            what the last run saw
// Each run:
//   1. rebuilds the box-score store from those files (a few seconds);
//   2. adds finished games from ESPN (NBA.com doesn't answer cloud servers);
//   3. copies the last 3 days of Betano snapshots and their injury reports from Firestore,
//      and keeps each injury report in raw/injuries/ (NBA-38);
//   4. updates results tracking;
//   5. builds the board from the newest snapshot and writes it, with the tracking summary,
//      to Firestore under the owner's account (read-only for the app).
// Steps 4 and 5 are skipped when there is no new snapshot and no new game.
// No OddsPapi request is made here. The service-account key comes from the
// FIREBASE_SERVICE_ACCOUNT environment variable and is never written or printed.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { parseEspnSummary, storeIdentity } from '../history/espn-boxscore.mjs';
import { updateFromEspn, datesBetween } from '../history/update-from-espn.mjs';
import { pullSnapshots } from '../odds/pull-snapshots.mjs';
import { run as trackResults } from '../odds/track-results.mjs';
import { buildBoard } from '../odds/daily-board.mjs';
import { readBetanoLines } from '../odds/betano-lines.mjs';
import { fitBestModel, MODEL_VERSION } from '../odds/best-model.mjs';
import { seasonEndingYear } from '../history/nba-stats-gamelog.mjs';
import catalogue from '../functions/betano-catalogue.json' with { type: 'json' };
import { qualityReport, formatQuality } from '../history/data-quality.mjs';
import { fetchInjuryReport } from '../history/nba-injury-report.mjs';
import { captureSpreads } from '../history/blowout-spreads.mjs';
import { accessToken } from './google-auth.mjs';
import { notifyOnce } from './notify.mjs';
import { firestore } from './firestore-rest.mjs';
import { guardSnapshots } from './snapshot-guard.mjs';
import snapshotTiming from '../functions/betano-snapshot.js';
import { bookmakerOnDay } from '../odds/bookmaker-name.mjs';

// NBA-42: tracking/bookmaker-watch.json, one entry per slate day: did OddsPapi have Betano lines?
export function recordBookmakerWatch(dataDir, dayDoc, log = () => {}) {
  const watch = dayDoc?.data?.bookmakerWatch;
  const day = dayDoc?.data?.slateDay;
  if (!watch || !day) return null;
  const file = join(dataDir, 'tracking', 'bookmaker-watch.json');
  const all = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  if (JSON.stringify(all[day]) === JSON.stringify(watch)) return watch;
  all[day] = watch;
  mkdirSync(join(dataDir, 'tracking'), { recursive: true });
  writeFileSync(file, JSON.stringify(all, null, 2));
  log(`Bookmaker watch ${day}: ${watch.bookmaker} ${watch.ok ? `${watch.openLines} open lines in ${watch.games} games` : `not checked (${watch.reason})`}.`);
  return watch;
}

const FIT_SEASON = '2025-26';
const usDate = ms => new Date(ms - 12 * 3600000).toISOString().slice(0, 10);
const walk = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]) : [];

// 1. The store, from the repo's compressed inputs: NBA.com seasons first, then ESPN games.
export function rebuildStore(dataDir, dbPath) {
  rmSync(dbPath, { force: true });
  const store = openBoxScoreStore(dbPath);
  const nba = walk(join(dataDir, 'raw', 'nba')).filter(f => f.endsWith('.json.gz')).sort();
  for (const file of nba) {
    const raw = gunzipSync(readFileSync(file));
    store.importGameLog({ parsed: parseLeagueGameLog(JSON.parse(raw.toString('utf8'))), raw, source: 'nba.com leaguegamelog', fetchedAt: '2026-12-08T00:00:00Z', rawPath: file });
  }
  const espn = walk(join(dataDir, 'raw', 'espn')).filter(f => f.endsWith('.json.gz')).sort();
  for (const file of espn) {
    const raw = gunzipSync(readFileSync(file));
    const game = parseEspnSummary(JSON.parse(raw.toString('utf8')), storeIdentity(store));
    if (game.skipped) continue;
    store.importGameLog({ parsed: game.parsed, raw, source: 'espn summary', fetchedAt: '2026-12-08T00:00:00Z', rawPath: file });
  }
  if (!nba.length) throw new Error('No NBA.com seasons in raw/nba: seed the data repo first.');
  return { store, nbaFiles: nba.length, espnFiles: espn.length };
}

function loadModel(store, modelsDir, fitSeason) {
  const file = join(modelsDir, `${MODEL_VERSION}-${fitSeason}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const model = fitBestModel(store, { fitSeason: seasonEndingYear(fitSeason) });
  mkdirSync(modelsDir, { recursive: true });
  writeFileSync(file, JSON.stringify(model));
  return model;
}

// Copy snapshot injury reports (JSON) into the data repo as .json.gz, once each.
export function saveInjuryReports(fromDir, toDir) {
  if (!existsSync(fromDir)) return { saved: 0 };
  let saved = 0;
  for (const name of readdirSync(fromDir).filter(n => /^snapshot-injuries-.*\.json$/.test(n))) {
    const target = join(toDir, name + '.gz');
    if (existsSync(target)) continue;
    const text = readFileSync(join(fromDir, name), 'utf8');
    JSON.parse(text);   // never save a corrupt copy
    mkdirSync(toDir, { recursive: true });
    writeFileSync(target, gzipSync(Buffer.from(text, 'utf8')));
    saved++;
  }
  return { saved };
}

// NBA-44: for each ESPN report saved with a snapshot in the last 72 hours, save the official NBA
// report published at or before that snapshot as raw/injuries/nba-official-<stamp>.json.gz.
// Saved once and never rewritten; a failure is only logged, so a later run tries again.
export const OFFICIAL_WINDOW_HOURS = 72;
export async function saveOfficialInjuryReports({ injuryDir, nowMs, fetchImpl = fetch, log = () => {}, fetchReport = fetchInjuryReport }) {
  if (!existsSync(injuryDir)) return { saved: 0, failed: 0 };
  const names = new Set(readdirSync(injuryDir));
  let saved = 0;
  let failed = 0;
  for (const name of [...names].sort()) {
    const m = name.match(/^snapshot-injuries-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.json\.gz$/);
    if (!m) continue;
    const stamp = `${m[1]}T${m[2]}-${m[3]}-${m[4]}Z`;
    const target = `nba-official-${stamp}.json.gz`;
    if (names.has(target)) continue;
    const takenMs = Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
    if (!(nowMs - takenMs <= OFFICIAL_WINDOW_HOURS * 3600000) || takenMs > nowMs) continue;
    const got = await fetchReport(takenMs, { fetchImpl });
    if (!got.ok) { failed += 1; log(`Official injury report for ${stamp}: ${got.reason}${got.detail ? ` (${got.detail})` : ''}.`); continue; }
    const record = { schemaVersion: 1, ok: true, snapshotTakenAt: `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`, reportSlot: got.stamp, url: got.url,
      reportTime: got.report.reportTime, fetchedAt: new Date(nowMs).toISOString(), entries: got.report.entries, notSubmitted: got.report.notSubmitted };
    writeFileSync(join(injuryDir, target), gzipSync(Buffer.from(JSON.stringify(record), 'utf8')));
    saved += 1;
  }
  return { saved, failed };
}

// Today's NBA notice, or null (slate day rolls over at 06:00 Lisbon).
export function nbaNotice(boards, nowMs) {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(nowMs - 6 * 3600000));
  const b = boards.find(x => x.day === day);
  const hl = (b?.lines ?? []).filter(l => l.highlight && Date.parse(l.startTime) > nowMs);
  if (!hl.length) return null;
  const first = Math.min(...hl.map(l => Date.parse(l.startTime)));
  const hhmm = new Date(first).toLocaleTimeString('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', minute: '2-digit', hour12: false });
  return { day, title: `🏀 NBA board: ${hl.length} highlight${hl.length === 1 ? '' : 's'}`, body: `First tip-off ${hhmm} Lisbon. Research candidates, not proven bets.` };
}

const resultCounts = lines => ({
  won: lines.filter(l => l.result === 'win').length, lost: lines.filter(l => l.result === 'loss').length,
  void: lines.filter(l => l.result === 'void').length, pending: lines.filter(l => l.result === 'pending').length
});

// A slate day for the app, with short keys so a 15-game night still fits in one document.
// Each row also carries its game (g), team and opponent abbreviations (tm, op) and, on a later
// board of the day, the morning price for the same side (mo), for the app's price-move arrow.
export function dayDocument({ day, board, takenAt, lines, morning }, { teamAbbr = new Map() } = {}) {
  const fixtureTeams = new Map();
  for (const l of lines) {
    if (!l.fixtureId || !l.teamId) continue;
    const set = fixtureTeams.get(l.fixtureId) ?? new Set();
    set.add(l.teamId);
    fixtureTeams.set(l.fixtureId, set);
  }
  const abbr = id => (id !== null && id !== undefined ? teamAbbr.get(id) ?? teamAbbr.get(Number(id)) ?? null : null);
  const opponentOf = l => [...(fixtureTeams.get(l.fixtureId) ?? [])].find(id => id !== l.teamId) ?? null;
  const separate = Boolean(morning?.takenAt) && morning.takenAt !== takenAt;
  const morningPrice = l => {
    const m = separate ? morning?.prices?.[l.key] : null;
    const p = m ? (l.side === 'over' ? m.over : m.under) : null;
    return Number.isFinite(p) ? p : null;
  };
  return {
    schemaVersion: 2, day, snapshotTakenAt: takenAt, morningTakenAt: morning?.takenAt ?? null,
    ...(board.researchOnly ? { researchOnly: true } : {}),   // NBA-40 review, 24 Dec: no highlights from this slate
    bookmaker: bookmakerOnDay(day, board.bookmaker ?? null),   // NBA-46: the app labels prices with it
    modelVersion: board.modelVersion, modelWeight: board.modelWeight, minValue: board.minValue,
    openLines: board.openLines ?? lines.length, players: board.players ?? null, highlighted: lines.filter(l => l.highlight).length,
    averageMargin: board.averageMargin ?? null, assumptions: board.assumptions ?? [], listedOut: board.listedOut ?? [],
    uncertainPlayers: board.uncertainPlayers ?? [], roleChangePlayers: board.roleChangePlayers ?? [],
    highlightResults: resultCounts(lines.filter(l => l.highlight)),
    rows: lines.map(l => ({ t: l.startTime, p: l.playerName, m: l.market, l: l.line, o: l.over, u: l.under,
      f: l.forecast, po: l.pOver, mp: l.modelPOver, s: l.side, v: l.value, h: l.highlight === true,
      i: l.injuryStatus ?? null, r: l.roleChange === true, a: l.actual ?? null, res: l.result,
      g: l.fixtureId ?? null, tm: abbr(l.teamId), op: abbr(opponentOf(l)), mo: morningPrice(l) })),
    morningHighlights: (morning?.highlighted ?? []).filter(Boolean).map(l => ({ p: l.playerName, m: l.market, l: l.line, s: l.side,
      price: l.price, a: l.actual ?? null, res: l.result, clv: l.clv ?? null }))
  };
}

// Results tab (10 Dec 2026): every finished highlight, in one document per month, plus an index
// with the months and, per day, calibration counts for ALL morning lines (too many to store one
// by one). Bins: the board's chance for its side, in 10% steps: [lines, sum of chances, wins].
export function resultsDocuments(settled, { teamAbbr = new Map(), nowMs = Date.now() } = {}) {
  const abbr = id => (id !== null && id !== undefined ? teamAbbr.get(id) ?? teamAbbr.get(Number(id)) ?? null : null);
  const fixtureTeams = new Map();
  for (const l of settled) {
    if (!l.fixtureId || !l.teamId) continue;
    const set = fixtureTeams.get(l.fixtureId) ?? new Set();
    set.add(l.teamId);
    fixtureTeams.set(l.fixtureId, set);
  }
  const sideChance = l => (l.side === 'over' ? l.pOver : 1 - l.pOver);
  const round = (x, d = 4) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);
  const finished = l => l.result === 'win' || l.result === 'loss' || l.result === 'void';
  const months = new Map();
  for (const l of settled) {
    if (!l.highlight || !finished(l) || !l.day) continue;
    const opponent = [...(fixtureTeams.get(l.fixtureId) ?? [])].find(id => id !== l.teamId) ?? null;
    const row = { d: l.day, b: l.closingOnly ? 'c' : 'm', t: l.startTime ?? null, p: l.playerName, tm: abbr(l.teamId), op: abbr(opponent),
      m: l.market, l: l.line, s: l.side, pr: l.price, pp: round(sideChance(l)), v: round(l.value), f: round(l.forecast, 1),
      a: l.actual ?? null, res: l.result, pf: round(l.profit), clv: round(l.clv),
      mn: round(l.minutes, 0), um: round(l.usualMinutes, 0) };   // NBA-43: minutes played and the player's usual minutes
    const month = l.day.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(row);
  }
  const days = new Map();
  for (const l of settled) {
    if (l.closingOnly || !(l.result === 'win' || l.result === 'loss') || !l.day || !Number.isFinite(l.pOver)) continue;
    if (!days.has(l.day)) days.set(l.day, Array.from({ length: 10 }, () => [0, 0, 0]));
    const p = sideChance(l), bin = days.get(l.day)[Math.min(9, Math.max(0, Math.floor(p * 10)))];
    bin[0] += 1; bin[1] = round(bin[1] + p); bin[2] += l.result === 'win' ? 1 : 0;
  }
  const sortRows = rows => rows.sort((a, b) => a.d.localeCompare(b.d) || String(a.t).localeCompare(String(b.t)) || a.p.localeCompare(b.p));
  return {
    index: { schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), months: [...months.keys()].sort(),
      days: [...days].sort((a, b) => a[0].localeCompare(b[0])).map(([d, calib]) => ({ d, calib })) },
    months: Object.fromEntries([...months].sort((a, b) => a[0].localeCompare(b[0])).map(([m, rows]) => [m, { schemaVersion: 1, month: m, rows: sortRows(rows) }]))
  };
}

// What the app needs from a board, small enough for one Firestore document.
export function boardDocument(board, snapshot) {
  return {
    schemaVersion: 1, snapshotTakenAt: snapshot.takenAt, createdAt: board.createdAt, modelVersion: board.modelVersion,
    modelWeight: board.modelWeight, minValue: board.minValue, openLines: board.openLines, players: board.players,
    highlighted: board.highlighted, averageMargin: board.averageMargin, assumptions: board.assumptions,
    roleChangePlayers: board.roleChangePlayers, listedOut: board.listedOut ?? [], uncertainPlayers: board.uncertainPlayers ?? [],
    unmatchedPlayers: board.unmatchedPlayers,
    rows: board.rows.map(r => ({
      startTime: r.startTime, player: r.playerName, market: r.market, line: r.line, over: r.over, under: r.under,
      forecast: r.forecast ?? null, pOver: r.pOver ?? null, modelPOver: r.modelPOver ?? null, side: r.bestSide ?? null,
      value: r.bestValue ?? null, highlight: r.highlight === true, injuryStatus: r.injuryStatus ?? null,
      roleChange: r.roleChange === true, note: r.note ?? null
    }))
  };
}

// Bump when the run writes new or differently shaped tracking files or app documents:
// the next run then does a full pass even without a new snapshot or game.
export const RUN_FORMAT = 11;   // 11: day documents carry the day's bookmaker (NBA-46); 10: pre-game spreads and the blowout table (NBA-45); 9: official NBA injury reports and the injury-report comparison (NBA-44); 8: minutes played and usual minutes on results (NBA-43); 7: model race (NBA-41) in results.md and results.json; 6: shadow board D and disagreement table in results.md (NBA-35); 5: Results tab documents; 4: data-quality report (NBA-13); 3: rows carry game, teams and morning price

export async function dailyRun({ dataDir, workDir, serviceAccount, nowMs = Date.now(), fetchImpl = fetch, log = console.log, fitSeason = FIT_SEASON }) {
  const token = await accessToken(serviceAccount, { fetchImpl });
  const db = firestore(token, { fetchImpl });
  mkdirSync(workDir, { recursive: true });
  // NBA-39: an empty morning snapshot must not cost the closing snapshot. Never blocks the run.
  try { await guardSnapshots({ db, nowMs, fetchImpl, log }); }
  catch (error) { log(`Snapshot guard skipped: ${error.message}`); }
  // NBA-42: keep the daily count of the bookmaker we left (Betano) in the data repo.
  try { recordBookmakerWatch(dataDir, await db.get(`betanoSnapshotDays/${snapshotTiming.slateDay(nowMs)}`), log); }
  catch (error) { log(`Bookmaker watch not copied: ${error.message}`); }
  const statePath = join(dataDir, 'state.json');
  const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};

  // 1–2. Store, then new ESPN games (from the day before the newest stored game to today).
  const dbPath = join(workDir, 'history.sqlite');
  const { store, nbaFiles, espnFiles } = rebuildStore(dataDir, dbPath);
  try {
    log(`Store rebuilt from ${nbaFiles} NBA.com seasons and ${espnFiles} ESPN games.`);
    const newest = store.db.prepare('SELECT MAX(game_date) d FROM game').get().d;
    const from = new Date(Date.parse(newest + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
    const dates = datesBetween(from, usDate(nowMs)).slice(-31);
    const espn = await updateFromEspn({ store, dates, fetchImpl, log, saveRaw: (game, text) => {
      const dir = join(dataDir, 'raw', 'espn', game.gameDate);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, `espn-summary-${game.eventId}.json.gz`);
      writeFileSync(file, gzipSync(Buffer.from(text, 'utf8')));
      return file;
    } });
    log(`ESPN: ${espn.imported} new games, ${espn.skipped} already stored.`);

    // 3. Snapshots and their injury reports.
    const oddsDir = join(workDir, 'raw', 'odds');
    await pullSnapshots({ days: 3, rawDir: oddsDir, nowMs, fetchImpl, token: () => token, log });
    // NBA-38: keep every snapshot's injury report (names and statuses) in the data repo, so
    // late news (who was listed at 11:00, at closing, and who really sat) can be measured.
    const injuryCopy = saveInjuryReports(join(workDir, 'raw', 'injuries'), join(dataDir, 'raw', 'injuries'));
    if (injuryCopy.saved) log(`Injury reports: ${injuryCopy.saved} saved to raw/injuries.`);
    // NBA-44: the NBA's official injury report at or before each snapshot (free, public PDFs).
    // Never blocks the run: a report that can't be fetched or read is retried on later runs.
    try {
      const official = await saveOfficialInjuryReports({ injuryDir: join(dataDir, 'raw', 'injuries'), nowMs, fetchImpl, log });
      if (official.saved || official.failed) log(`Official injury reports: ${official.saved} saved, ${official.failed} not available yet.`);
    } catch (error) { log(`Official injury reports skipped: ${error.message}`); }
    // NBA-45: the pre-game spread of today's games (one free ESPN request), read only once the
    // day has a snapshot, so the first reading kept is the one right after the decision snapshot.
    // Never blocks the run.
    try {
      const today = snapshotTiming.slateDay(nowMs);
      const stampDay = n => { const m = n.match(/(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z/); return m ? snapshotTiming.slateDay(Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`)) : null; };
      const hasSnapshot = existsSync(oddsDir) && readdirSync(oddsDir).some(n => n.startsWith('odds-by-tournaments-') && stampDay(n) === today);
      const added = hasSnapshot ? await captureSpreads({ trackingDir: join(dataDir, 'tracking'), slateDays: [today], nowMs, fetchImpl }) : 0;
      if (added) log(`Pre-game spreads: ${added} games recorded.`);
    } catch (error) { log(`Pre-game spreads skipped: ${error.message}`); }
    const snapshots = (existsSync(oddsDir) ? readdirSync(oddsDir) : []).filter(n => n.startsWith('odds-by-tournaments-')).sort();
    const latest = snapshots.at(-1) ?? null;
    if (latest === state.lastSnapshot && espn.imported === 0 && state.format === RUN_FORMAT) {
      log('No new snapshot and no new game: nothing else to do.');
      return { skipped: true };
    }

    // NBA-13: data-quality report after every import, saved with the tracking files.
    const quality = qualityReport(store.db);
    mkdirSync(join(dataDir, 'tracking'), { recursive: true });
    writeFileSync(join(dataDir, 'tracking', 'data-quality.md'), formatQuality(quality) + '\n');
    log(`Data quality: ${quality.problems === 0 ? 'no hard problems' : `${quality.problems} hard problems (see tracking/data-quality.md)`}.`);

    // 4. Results tracking.
    store.close();
    const tracking = trackResults(['--db', dbPath, '--raw-dir', oddsDir, '--tracking', join(dataDir, 'tracking'), '--models', join(workDir, 'models'), '--fit-season', fitSeason]);
    const reopened = openBoxScoreStore(dbPath);
    try {
      // 5. Board from the newest snapshot, with the injury report saved with it.
      const uids = await db.listIds('users');
      if (uids.length !== 1) throw new Error(`Expected exactly one app user, found ${uids.length}. Nothing written.`);
      const owner = `users/${uids[0]}/researchBoards`;
      // One document per slate day: the last board of the day (what the app shows at night)
      // with each line's result, plus how the morning board's highlights did. Last 21 days.
      const recent = tracking.boards.slice(-21);
      const teamAbbr = new Map(reopened.db.prepare('SELECT team_id, abbreviation FROM team').all().map(t => [t.team_id, t.abbreviation]));
      for (const day of recent) await db.set(`${owner}/${day.day}`, dayDocument(day, { teamAbbr }));
      const index = tracking.boards.slice(-60).map(day => ({ day: day.day, ...resultCounts(day.lines.filter(l => l.highlight)),
        openLines: day.board.openLines ?? day.lines.length, highlighted: day.lines.filter(l => l.highlight).length }));
      await db.set(`${owner}/days`, { schemaVersion: 2, updatedAt: new Date(nowMs).toISOString(), days: index.reverse() });
      log(`Boards written for ${recent.map(d => d.day).join(', ') || 'no day'}.`);
      await db.set(`${owner}/tracking`, { schemaVersion: 1, updatedAt: new Date(nowMs).toISOString(), days: tracking.days, summary: tracking.summary });
      // Results tab: finished highlights per month, and the index (months + calibration counts).
      const results = resultsDocuments(tracking.settled, { teamAbbr, nowMs });
      for (const [month, monthDoc] of Object.entries(results.months)) await db.set(`${owner}/results-${month}`, monthDoc);
      await db.set(`${owner}/results`, results.index);
      log(`Results: ${Object.values(results.months).reduce((n, m) => n + m.rows.length, 0)} finished highlights in ${results.index.months.length} month(s).`);
      // Push notification (owner, 20 Dec): once a day, at the first board with highlights for
      // games that have not started.
      try {
        const msg = nbaNotice(tracking.boards, nowMs);
        if (msg) {
          const r = await notifyOnce({ serviceAccount, kind: 'nba', day: msg.day, title: msg.title, body: msg.body, stateFile: join(dataDir, 'tracking', 'notify.json'), fetchImpl, log });
          log(`Notify: NBA ${r.reason}${r.sent ? ` (${r.sent})` : ''}.`);
        }
      } catch (e) { log(`Notify: NBA not sent (${e.message}).`); }
    } finally {
      reopened.close();
    }
    writeFileSync(statePath, JSON.stringify({ format: RUN_FORMAT, lastSnapshot: latest, lastRunAt: new Date(nowMs).toISOString() }, null, 2) + '\n');
    return { skipped: false, latest };
  } finally {
    try { store.close(); } catch { /* already closed */ }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { data: { type: 'string', default: '.' }, work: { type: 'string', default: '/tmp/nba-run' } } });
  const key = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!key) { console.error('FIREBASE_SERVICE_ACCOUNT is not set.'); process.exit(1); }
  dailyRun({ dataDir: values.data, workDir: values.work, serviceAccount: JSON.parse(key) })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
