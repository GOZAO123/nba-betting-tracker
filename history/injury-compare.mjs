// Official NBA injury report vs ESPN's (NBA-44). Tracking only: nothing here changes a board.
//
// For each frozen board that has both reports saved with its snapshot, compare who each report
// listed as out or uncertain for that night's games, and what really happened (did the player
// appear in the box score). Uncertain = Questionable or Doubtful (official); doubtful,
// questionable or day-to-day (ESPN).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const normName = name => String(name ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, ' ').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

// The official report names teams in full; the store and ESPN use abbreviations.
export const TEAM_ABBR = {
  'Atlanta Hawks': 'ATL', 'Boston Celtics': 'BOS', 'Brooklyn Nets': 'BKN', 'Charlotte Hornets': 'CHA', 'Chicago Bulls': 'CHI',
  'Cleveland Cavaliers': 'CLE', 'Dallas Mavericks': 'DAL', 'Denver Nuggets': 'DEN', 'Detroit Pistons': 'DET', 'Golden State Warriors': 'GSW',
  'Houston Rockets': 'HOU', 'Indiana Pacers': 'IND', 'LA Clippers': 'LAC', 'Los Angeles Clippers': 'LAC', 'Los Angeles Lakers': 'LAL',
  'Memphis Grizzlies': 'MEM', 'Miami Heat': 'MIA', 'Milwaukee Bucks': 'MIL', 'Minnesota Timberwolves': 'MIN', 'New Orleans Pelicans': 'NOP',
  'New York Knicks': 'NYK', 'Oklahoma City Thunder': 'OKC', 'Orlando Magic': 'ORL', 'Philadelphia 76ers': 'PHI', 'Phoenix Suns': 'PHX',
  'Portland Trail Blazers': 'POR', 'Sacramento Kings': 'SAC', 'San Antonio Spurs': 'SAS', 'Toronto Raptors': 'TOR', 'Utah Jazz': 'UTA',
  'Washington Wizards': 'WAS'
};

const OFFICIAL_UNCERTAIN = new Set(['Questionable', 'Doubtful']);
const ESPN_UNCERTAIN = new Set(['doubtful', 'questionable', 'day-to-day']);

const readGz = file => JSON.parse(gunzipSync(readFileSync(file)).toString('utf8'));

// "12/16/2026" -> "2026-12-16"
const isoDate = d => { const m = String(d).match(/^(\d\d)\/(\d\d)\/(\d{4})$/); return m ? `${m[3]}-${m[1]}-${m[2]}` : null; };

// Per board: the two reports' views of that night's players, and who appeared.
// `appeared(nameKey, gameDate)`: true / false when the player's team played, null when unknown.
export function compareReports({ official, espn, gameDates, teams, appeared }) {
  // G League assignments and two-way players are listed out every night and never matter for
  // NBA player props, so they're left out of the comparison.
  // Both reports are limited to the same teams: those with lines on the board that night.
  const officialTonight = official.entries.filter(e => gameDates.has(isoDate(e.gameDate)) && teams.has(TEAM_ABBR[e.team])
    && !/^G League\b/i.test(e.reason ?? ''));
  const off = new Map(officialTonight.map(e => [normName(e.player), { status: e.status, gameDate: isoDate(e.gameDate) }]));
  const dateOfTeam = new Map();
  for (const e of officialTonight) dateOfTeam.set(e.team, isoDate(e.gameDate));
  const esp = new Map(espn.filter(e => teams.has(e.team)).map(e => [normName(e.name), e.status]));
  const row = (source, list) => {
    const out = { listedOut: 0, outButPlayed: 0, uncertain: 0, uncertainPlayed: 0, uncertainSat: 0, unknown: 0 };
    for (const { key, status, gameDate } of list) {
      const isOut = source === 'official' ? status === 'Out' : status === 'out';
      const isUncertain = source === 'official' ? OFFICIAL_UNCERTAIN.has(status) : ESPN_UNCERTAIN.has(status);
      if (!isOut && !isUncertain) continue;
      const played = appeared(key, gameDate);
      if (played === null) { out.unknown += 1; continue; }
      if (isOut) { out.listedOut += 1; if (played) out.outButPlayed += 1; }
      else { out.uncertain += 1; if (played) out.uncertainPlayed += 1; else out.uncertainSat += 1; }
    }
    return out;
  };
  const fallbackDate = [...gameDates][0];
  const officialRows = [...off].map(([key, v]) => ({ key, status: v.status, gameDate: v.gameDate }));
  const espnRows = [...esp].map(([key, status]) => ({ key, status, gameDate: off.get(key)?.gameDate ?? fallbackDate }));
  // Players one report lists as out or uncertain and the other doesn't list at all.
  const flagged = (status, src) => (src === 'official' ? status === 'Out' || OFFICIAL_UNCERTAIN.has(status) : status === 'out' || ESPN_UNCERTAIN.has(status));
  const onlyOfficial = officialRows.filter(r => flagged(r.status, 'official') && !esp.has(r.key));
  const onlyEspn = espnRows.filter(r => flagged(r.status, 'espn') && !off.has(r.key));
  const sat = list => list.filter(r => appeared(r.key, r.gameDate) === false).length;
  return {
    official: row('official', officialRows), espn: row('espn', espnRows),
    onlyOfficial: onlyOfficial.length, onlyOfficialSat: sat(onlyOfficial),
    onlyEspn: onlyEspn.length, onlyEspnSat: sat(onlyEspn), notSubmitted: official.notSubmitted?.length ?? 0
  };
}

// Every board with both reports. `boards`: frozen boards [{ slateDay, snapshotTakenAt, lines }].
// `store`: the box-score store (to see who appeared). Days whose games aren't final are skipped.
export function injuryComparison({ boards, injuryDir, store }) {
  if (!existsSync(injuryDir)) return [];
  const files = new Set(readdirSync(injuryDir));
  const players = new Map();
  for (const p of store.db.prepare('SELECT player_id, name FROM player').all()) {
    const k = normName(p.name);
    players.set(k, players.has(k) ? null : p.player_id);   // ambiguous names: never guessed
  }
  const appearedQuery = store.db.prepare(`SELECT 1 FROM player_game pg JOIN game g USING(game_id) WHERE pg.player_id = ? AND g.game_date = ? LIMIT 1`);
  const teamPlayed = store.db.prepare(`SELECT 1 FROM game WHERE game_date = ? LIMIT 1`);
  const abbr = new Map(store.db.prepare('SELECT team_id, abbreviation FROM team').all().map(t => [t.team_id, t.abbreviation]));
  const appeared = (key, gameDate) => {
    const id = players.get(key);
    if (!id || !gameDate || !teamPlayed.get(gameDate)) return null;
    return Boolean(appearedQuery.get(id, gameDate));
  };
  const out = [];
  for (const b of boards) {
    const stamp = String(b.snapshotTakenAt).replace(/:/g, '-');
    const officialFile = `nba-official-${stamp}.json.gz`;
    const espnFile = `snapshot-injuries-${stamp}.json.gz`;
    if (!files.has(officialFile) || !files.has(espnFile) || !b.lines?.length) continue;
    const official = readGz(join(injuryDir, officialFile));
    if (!official.ok) continue;
    const gameDates = new Set(b.lines.map(l => l.gameDate));
    if (![...gameDates].every(d => teamPlayed.get(d))) continue;   // results not in yet
    const espn = readGz(join(injuryDir, espnFile));
    const teams = new Set(b.lines.map(l => abbr.get(l.teamId)).filter(Boolean));   // the night's teams (ESPN lists the whole league)
    out.push({ slateDay: b.slateDay, snapshotTakenAt: b.snapshotTakenAt, officialReport: official.reportTime,
      ...compareReports({ official, espn, gameDates, teams, appeared }) });
  }
  return out;
}

export function formatInjuryComparison(rows) {
  const out = ['## Injury reports: official NBA vs ESPN (NBA-44, tracking only)', '',
    'Each frozen board\'s snapshot, with the official report published at or before it (US Eastern 15-minute slots) and ESPN\'s report saved with the snapshot. "Sat" = not in the box score of a game his team played. Uncertain = questionable or doubtful (ESPN also day-to-day).', ''];
  if (!rows.length) return [...out, 'No settled board with both reports yet.', ''].join('\n');
  const sum = k => rows.reduce((s, r) => s + k(r), 0);
  out.push('| Source | Boards | Listed out | Out but played | Uncertain | Uncertain who played | Uncertain who sat | Listed only by this source (of them sat) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  out.push(`| Official NBA | ${rows.length} | ${sum(r => r.official.listedOut)} | ${sum(r => r.official.outButPlayed)} | ${sum(r => r.official.uncertain)} | ${sum(r => r.official.uncertainPlayed)} | ${sum(r => r.official.uncertainSat)} | ${sum(r => r.onlyOfficial)} (${sum(r => r.onlyOfficialSat)}) |`);
  out.push(`| ESPN | ${rows.length} | ${sum(r => r.espn.listedOut)} | ${sum(r => r.espn.outButPlayed)} | ${sum(r => r.espn.uncertain)} | ${sum(r => r.espn.uncertainPlayed)} | ${sum(r => r.espn.uncertainSat)} | ${sum(r => r.onlyEspn)} (${sum(r => r.onlyEspnSat)}) |`);
  out.push('', `Boards (snapshot times, UTC): ${rows.map(r => `${r.snapshotTakenAt.slice(5, 10)} ${r.snapshotTakenAt.slice(11, 16)}`).join(', ')}. Each night has up to 4 snapshots, so a player can count once per snapshot. G League assignments and two-way players are left out, and so are names that can't be matched to exactly one stored player.`, '');
  return out.join('\n');
}
