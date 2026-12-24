#!/usr/bin/env node
// Today's board (NBA-18): every Betano line, the model's view of it, and the best values.
//
//   node odds/daily-board.mjs --odds data/raw/odds/<odds file>.json --catalogue data/raw/odds/<catalogue>.json
//        [--db data/history.sqlite] [--fit-season 2025-26] [--out data/boards] [--min-value 0.03]
//
// For each open, two-sided line: the model's median forecast, P(over), the fair price, Betano's
// prices and the expected value of each side (probability x decimal price - 1). Lines whose
// better side has expected value of at least --min-value are highlighted. The model doesn't
// When an ESPN injury report is given (--injuries, or the newest one with --latest), players
// listed out are not scored and their teammates are forecast with the model variant that
// knows who is missing. Without a report, the variant fitted without absences is used.

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { seasonEndingYear } from '../history/nba-stats-gamelog.mjs';
import { compactCatalogue, readBetanoLines, normaliseName } from './betano-lines.mjs';
import { fitBestModel, forecastUpcoming, MODEL_VERSION } from './best-model.mjs';
import espn from '../functions/espn-injuries.js';
import { bookmakerName } from './bookmaker-name.mjs';

// NBA-40 review, 24 Dec 2026 (owner's OK): the model's big disagreements with Betano did not come
// true (Q1: 53.0% happened, 95% 49.6–56.5%, cut-off 58.4%). From the 24 Dec slate on the board is
// research only: every line keeps the model's and Betano's chances, nothing is highlighted. The
// old rule's picks are still marked (ruleMatch) and tracked as shadow boards, never shown as picks.
export const RESEARCH_SINCE = '2026-12-24';

// Statuses that make the player's own minutes too uncertain to highlight.
const UNCERTAIN = new Set(['doubtful', 'questionable', 'day-to-day']);

// US calendar date of a tip-off: NBA games start between 16:00 and 04:00 UTC, so 12 hours
// earlier always lands on the US date.
export const usGameDate = startTime => new Date(Date.parse(startTime) - 12 * 3600000).toISOString().slice(0, 10);

// Players seen in the last two seasons, by normalised name. Two players with the same
// normalised name are ambiguous and never matched.
export function playerIndex(store) {
  const rows = store.db.prepare(`SELECT p.player_id, p.name, MAX(g.game_date) last_date
    FROM player p JOIN player_game pg USING(player_id) JOIN game g USING(game_id)
    WHERE g.season_start_year >= (SELECT MAX(season_start_year) - 1 FROM game)
    GROUP BY p.player_id`).all();
  const index = new Map();
  for (const row of rows) {
    const key = normaliseName(row.name);
    index.set(key, index.has(key) ? null : row.player_id);
  }
  const latestTeam = store.db.prepare(`SELECT pg.team_id FROM player_game pg JOIN game g USING(game_id)
    WHERE pg.player_id = ? ORDER BY g.game_date DESC LIMIT 1`);
  return { find: name => index.get(normaliseName(name)) ?? null, teamOf: id => latestTeam.get(id)?.team_id ?? null };
}

// How much the board trusts the model against Betano's own (margin-free) price. The model is
// calibrated on average, but Betano also knows tonight's news, so until tracked results show the
// model beats the closing line, the board meets the market halfway.
export const MODEL_WEIGHT = 0.5;

export function buildBoard(store, model, lines, { minValue = 0.03, modelWeight = MODEL_WEIGHT, injuries = null, researchOnly = false } = {}) {
  const players = playerIndex(store);
  // Injury report: NBA.com player id -> status. Names that don't match are listed, never guessed.
  const injuryStatus = new Map();
  const injuriesUnmatched = [];
  for (const injury of injuries ?? []) {
    const id = players.find(injury.name);
    if (id) injuryStatus.set(id, injury.status); else injuriesUnmatched.push(injury.name);
  }
  const absentPlayerIds = injuries ? [...injuryStatus].filter(([, status]) => status === 'out').map(([id]) => id) : null;
  const open = lines.filter(line => line.active && line.marketActive && line.twoSided);
  const matched = new Map();
  for (const line of open) {
    if (!matched.has(line.playerName)) {
      const playerId = players.find(line.playerName);
      matched.set(line.playerName, playerId ? { playerId, teamId: players.teamOf(playerId) } : null);
    }
  }
  // Each game's two teams, from its matched players' current teams.
  const fixtureTeams = new Map();
  for (const line of open) {
    const m = matched.get(line.playerName);
    if (!m?.teamId) continue;
    const counts = fixtureTeams.get(line.fixtureId) ?? new Map();
    counts.set(m.teamId, (counts.get(m.teamId) ?? 0) + 1);
    fixtureTeams.set(line.fixtureId, counts);
  }
  const forecasts = new Map();
  const rows = [];
  const unmatched = new Set();
  for (const line of open) {
    const m = matched.get(line.playerName);
    if (!m) { unmatched.add(line.playerName); continue; }
    const status = injuryStatus.get(m.playerId) ?? null;
    if (status === 'out') {
      rows.push({ ...line, playerId: m.playerId, injuryStatus: status, forecast: null, note: 'listed out' });
      continue;
    }
    const teams = [...(fixtureTeams.get(line.fixtureId) ?? new Map()).entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
    const opponentId = teams.slice(0, 2).find(id => id !== m.teamId) ?? null;
    const gameDate = usGameDate(line.startTime);
    const key = `${m.playerId}|${line.fixtureId}`;
    if (!forecasts.has(key)) {
      forecasts.set(key, forecastUpcoming(store, model, { playerId: m.playerId, teamId: m.teamId, opponentId, gameDate, absentPlayerIds }));
    }
    const f = forecasts.get(key);
    const market = f.markets[line.market];
    if (market.forecast === null) {
      rows.push({ ...line, playerId: m.playerId, forecast: null, note: 'not enough recent games' });
      continue;
    }
    const modelPOver = market.pOver(line.line);
    const marketPOver = (1 / line.over) / (1 / line.over + 1 / line.under);
    const pOver = modelWeight * modelPOver + (1 - modelWeight) * marketPOver;
    const evOver = pOver * line.over - 1;
    const evUnder = (1 - pOver) * line.under - 1;
    const best = evOver >= evUnder ? { side: 'over', value: evOver } : { side: 'under', value: evUnder };
    rows.push({
      ...line, playerId: m.playerId, teamId: m.teamId, opponentId, gameDate,
      forecast: market.forecast, modelPOver, marketPOver, pOver, fairOver: 1 / pOver, fairUnder: 1 / (1 - pOver),
      evOver, evUnder, bestSide: best.side, bestValue: best.value,
      injuryStatus: status, absentTeammates: f.absentTeammates, variant: f.variant,
      roleChange: f.roleChange, minutesRecent: f.minutesRecent, minutesPreceding: f.minutesPreceding,
      modelWeight, highlight: false, lastGame: f.lastGame, opponentGames: f.opponentGames
    });
  }
  rows.sort((a, b) => (b.bestValue ?? -9) - (a.bestValue ?? -9));
  // Highlight at most one line per player and market (Betano lists alternative lines), never
  // for a role change, and only from the expected-value threshold up.
  const taken = new Set();
  for (const row of rows) {
    if (row.forecast === null || row.roleChange || UNCERTAIN.has(row.injuryStatus) || row.bestValue < minValue) continue;
    const key = `${row.playerId}|${row.fixtureId}|${row.market}`;
    if (taken.has(key)) continue;
    taken.add(key);
    if (researchOnly) row.ruleMatch = true;
    else row.highlight = true;
  }
  const bookmaker = lines.find(l => l.bookmaker)?.bookmaker ?? null;   // NBA-46: label the board with its real bookmaker
  return {
    schemaVersion: 1, ...(bookmaker ? { bookmaker } : {}), ...(researchOnly ? { researchOnly: true } : {}), modelVersion: model.modelVersion, fitSeason: model.fitSeason, minValue, modelWeight,
    createdAt: new Date().toISOString(),
    linesSeen: lines.length, openLines: open.length, players: matched.size,
    unmatchedPlayers: [...unmatched].sort(), highlighted: rows.filter(r => r.highlight).length,
    roleChangePlayers: [...new Set(rows.filter(r => r.roleChange).map(r => r.playerName))].sort(),
    injuryReport: injuries ? { entries: injuries.length, matched: injuryStatus.size, out: absentPlayerIds.length,
      unmatched: injuriesUnmatched.sort(), takenAt: injuries.takenAt ?? null } : null,
    listedOut: [...new Set(rows.filter(r => r.injuryStatus === 'out').map(r => r.playerName))].sort(),
    uncertainPlayers: [...new Set(rows.filter(r => UNCERTAIN.has(r.injuryStatus)).map(r => `${r.playerName} (${r.injuryStatus})`))].sort(),
    averageMargin: open.reduce((s, l) => s + l.margin, 0) / (open.length || 1),
    assumptions: [injuries
        ? `ESPN injury report used${injuries.takenAt ? ` (fetched ${injuries.takenAt})` : ''}: players listed out are not scored; teammates are forecast knowing who is out. Late changes after the report are not known.`
        : 'No injury report given: forecasts use the model variant fitted without absence information.',
      `Probabilities are ${Math.round(100 * modelWeight)}% model and ${Math.round(100 * (1 - modelWeight))}% ${bookmakerName(bookmaker)}'s margin-free price, until tracked results show how far the model can be trusted.`,
      'Model probabilities are calibrated on past seasons to about 1 percentage point; expected value has the same uncertainty.'],
    rows
  };
}

const pct = v => (v >= 0 ? '+' : '') + (100 * v).toFixed(1) + '%';
export function formatBoard(board, { limit = 40 } = {}) {
  const lisbon = iso => new Date(iso).toLocaleString('en-GB', { timeZone: 'Europe/Lisbon', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  const lines = [
    `# ${board.bookmaker ? bookmakerName(board.bookmaker) : 'Bookmaker'} NBA board (${new Date(board.createdAt).toLocaleString('en-GB', { timeZone: 'Europe/Lisbon' })} Lisbon)`,
    '',
    `${board.openLines} open lines for ${board.players} players. Average ${bookmakerName(board.bookmaker)} margin ${(100 * board.averageMargin).toFixed(1)}%.`,
    `Model ${board.modelVersion}, fitted on ${board.fitSeason - 1}-${String(board.fitSeason).slice(2)}.`,
    board.highlighted
      ? `**${board.highlighted} highlighted line(s)** (one per player and market, expected value of at least ${pct(board.minValue)}). Highlights are research candidates, not proven bets.`
      : `**No line reaches ${pct(board.minValue)} expected value. No pick is the right call today.**`,
    '', ...board.assumptions.map(a => `- ${a}`),
    board.unmatchedPlayers.length ? `- Not matched to NBA.com data (skipped): ${board.unmatchedPlayers.join(', ')}` : '',
    board.roleChangePlayers.length ? `- Role change, model not trusted, never highlighted: ${board.roleChangePlayers.join(', ')}` : '',
    board.listedOut?.length ? `- Listed out by ESPN (Betano may void these lines): ${board.listedOut.join(', ')}` : '',
    board.uncertainPlayers?.length ? `- Uncertain status, never highlighted: ${board.uncertainPlayers.join(', ')}` : '',
    board.injuryReport?.unmatched.length ? `- Injury report names not matched to NBA.com data (ignored): ${board.injuryReport.unmatched.join(', ')}` : '',
    '',
    'Tip-off | Player | Market | Line | Forecast | P(over) | Betano over / under | Fair over / under | Best side | Value',
    '--- | --- | --- | ---: | ---: | ---: | --- | --- | --- | ---:'
  ];
  const rest = board.rows.filter(r => !r.highlight && r.forecast !== null);
  const shown = [...board.rows.filter(r => r.highlight), ...rest.filter(r => !r.roleChange), ...rest.filter(r => r.roleChange)].slice(0, limit);
  for (const r of shown) {
    lines.push([lisbon(r.startTime), (r.highlight ? '**' : '') + r.playerName + (r.highlight ? '**' : ''), r.market, r.line,
      r.forecast.toFixed(1), (100 * r.pOver).toFixed(0) + '%', `${r.over.toFixed(2)} / ${r.under.toFixed(2)}`,
      `${r.fairOver.toFixed(2)} / ${r.fairUnder.toFixed(2)}`, r.bestSide, pct(r.bestValue) + (r.roleChange ? ' (role change)' : '')].join(' | '));
  }
  return lines.filter(line => line !== undefined).join('\n');
}

export function run(argv, { log = console.log } = {}) {
  const { values } = parseArgs({ args: argv, options: {
    odds: { type: 'string' }, catalogue: { type: 'string' },
    latest: { type: 'boolean', default: false },
    injuries: { type: 'string' },
    'raw-dir': { type: 'string', default: 'data/raw/odds' },
    db: { type: 'string', default: 'data/history.sqlite' },
    'fit-season': { type: 'string', default: '2025-26' },
    models: { type: 'string', default: 'data/models' },
    out: { type: 'string', default: 'data/boards' },
    'min-value': { type: 'string', default: '0.03' },
    'model-weight': { type: 'string', default: String(MODEL_WEIGHT) }
  } });
  if (values.latest) {
    // Newest odds snapshot and newest catalogue in the raw folder (file names sort by time).
    const files = readdirSync(values['raw-dir']).sort();
    const pick = prefix => files.filter(name => name.startsWith(prefix)).at(-1);
    const odds = pick('odds-by-tournaments-132-betano.pt-');
    const injuryDir = join(dirname(values['raw-dir']), 'injuries');
    const injuryFile = existsSync(injuryDir) ? readdirSync(injuryDir).filter(n => n.startsWith('espn-injuries-')).sort().at(-1) : null;
    if (injuryFile) values.injuries ??= join(injuryDir, injuryFile);
    const catalogue = pick('markets-catalogue-');
    if (!odds || !catalogue) throw new Error(`No odds snapshot or catalogue in ${values['raw-dir']}.`);
    values.odds ??= join(values['raw-dir'], odds);
    values.catalogue ??= join(values['raw-dir'], catalogue);
  }
  if (!values.odds || !values.catalogue) throw new Error('Give --odds and --catalogue files, or --latest.');
  const fitSeason = seasonEndingYear(values['fit-season']);
  if (!fitSeason) throw new Error('Fit season must look like 2025-26.');
  const store = openBoxScoreStore(values.db);
  try {
    const modelFile = join(values.models, `${MODEL_VERSION}-${values['fit-season']}.json`);
    let model;
    if (existsSync(modelFile)) {
      model = JSON.parse(readFileSync(modelFile, 'utf8'));
    } else {
      log(`Fitting the model on ${values['fit-season']} (about a minute, once)...`);
      model = fitBestModel(store, { fitSeason });
      mkdirSync(dirname(modelFile), { recursive: true });
      writeFileSync(modelFile, JSON.stringify(model));
    }
    const compact = compactCatalogue(JSON.parse(readFileSync(values.catalogue, 'utf8')));
    const { lines } = readBetanoLines(JSON.parse(readFileSync(values.odds, 'utf8')), compact);
    let injuries = null;
    if (values.injuries) {
      injuries = espn.parseEspnInjuries(JSON.parse(readFileSync(values.injuries, 'utf8')));
      // File names carry the fetch time: espn-injuries-2026-12-08T20-30-00Z.json
      const stamp = values.injuries.match(/espn-injuries-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z/);
      injuries.takenAt = stamp ? `${stamp[1]}T${stamp[2]}:${stamp[3]}:${stamp[4]}Z` : null;
      const ageHours = injuries.takenAt ? (Date.now() - Date.parse(injuries.takenAt)) / 3600000 : null;
      if (ageHours !== null && ageHours > 12) log(`Warning: the injury report is ${ageHours.toFixed(0)} hours old.`);
    }
    const board = buildBoard(store, model, lines, { minValue: Number(values['min-value']), modelWeight: Number(values['model-weight']), injuries, researchOnly: true });
    mkdirSync(values.out, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = join(values.out, `board-${stamp}`);
    writeFileSync(file + '.json', JSON.stringify(board, null, 2));
    const text = formatBoard(board);
    writeFileSync(file + '.md', text + '\n');
    log(text + `\n\nSaved: ${file}.md`);
    return board;
  } finally {
    store.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try { run(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
