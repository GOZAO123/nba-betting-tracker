// NBA-13: data-quality report for the historical box-score store. Read-only.
// Usage: node history/data-quality.mjs --db data/history.sqlite [--out report.md]
// Checks per season: games, players, teams; every game has two teams with enough players;
// team minutes add up (240, +25 per overtime); impossible box scores; the same game stored
// twice (NBA.com and ESPN use different game IDs); players on two teams the same day;
// missing names; import rejections and corrections.
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { openBoxScoreStore } from './box-score-store.mjs';

const all = (db, sql, ...args) => db.prepare(sql).all(...args);
const one = (db, sql, ...args) => db.prepare(sql).get(...args);

export function qualityReport(db) {
  const seasons = all(db, `SELECT season_start_year AS season, season_type AS type, COUNT(*) AS games,
      MIN(game_date) AS first, MAX(game_date) AS last FROM game GROUP BY 1, 2 ORDER BY 1, 2`).map(s => ({
    ...s,
    playerGames: one(db, `SELECT COUNT(*) AS n FROM player_game pg JOIN game g USING(game_id) WHERE g.season_start_year = ? AND g.season_type = ?`, s.season, s.type).n,
    players: one(db, `SELECT COUNT(DISTINCT player_id) AS n FROM player_game pg JOIN game g USING(game_id) WHERE g.season_start_year = ? AND g.season_type = ?`, s.season, s.type).n,
    teams: one(db, `SELECT COUNT(DISTINCT team_id) AS n FROM player_game pg JOIN game g USING(game_id) WHERE g.season_start_year = ? AND g.season_type = ?`, s.season, s.type).n,
    dnp: one(db, `SELECT COUNT(*) AS n FROM player_game pg JOIN game g USING(game_id) WHERE g.season_start_year = ? AND g.season_type = ? AND (pg.minutes IS NULL OR pg.minutes = 0)`, s.season, s.type).n
  }));

  // Per game and team: players, minutes, points.
  const teamGames = all(db, `SELECT g.game_id, g.game_date, g.season_start_year AS season, g.home_team_id, g.away_team_id, pg.team_id,
      COUNT(*) AS players, SUM(CASE WHEN pg.minutes > 0 THEN 1 ELSE 0 END) AS played, ROUND(SUM(COALESCE(pg.minutes, 0)), 1) AS minutes,
      SUM(COALESCE(pg.pts, 0)) AS pts FROM game g JOIN player_game pg USING(game_id) GROUP BY g.game_id, pg.team_id`);
  const byGame = new Map();
  for (const t of teamGames) { if (!byGame.has(t.game_id)) byGame.set(t.game_id, []); byGame.get(t.game_id).push(t); }
  const notTwoTeams = [...byGame].filter(([, ts]) => ts.length !== 2).map(([id, ts]) => ({ game: id, date: ts[0].game_date, teams: ts.length }));
  const teamMismatch = [...byGame].filter(([, ts]) => {
    const g = ts[0]; if (g.home_team_id === null) return false;
    const ids = new Set(ts.map(t => t.team_id)); return !(ids.has(g.home_team_id) && ids.has(g.away_team_id));
  }).map(([id, ts]) => ({ game: id, date: ts[0].game_date }));
  const fewPlayers = teamGames.filter(t => t.played < 5).map(t => ({ game: t.game_id, date: t.game_date, team: t.team_id, played: t.played }));
  // 240 minutes per team in regulation, +25 per overtime. NBA.com gives each player's minutes as a
  // whole number, so a team's total can drift a few minutes: up to ±5 is rounding, beyond is a problem.
  const oddMinutes = teamGames.filter(t => { const extra = t.minutes - 240; return t.minutes < 235 || Math.abs(extra - 25 * Math.round(extra / 25)) > 5; })
    .map(t => ({ game: t.game_id, date: t.game_date, team: t.team_id, minutes: t.minutes }));
  const minutesMismatch = [...byGame].filter(([, ts]) => ts.length === 2 && Math.abs(ts[0].minutes - ts[1].minutes) > 5)
    .map(([id, ts]) => ({ game: id, date: ts[0].game_date, minutes: ts.map(t => t.minutes) }));

  // Impossible box scores.
  const rules = {
    'negative stat': 'MIN(COALESCE(fgm,0),COALESCE(fga,0),COALESCE(fg3m,0),COALESCE(fg3a,0),COALESCE(ftm,0),COALESCE(fta,0),COALESCE(reb,0),COALESCE(ast,0),COALESCE(pts,0),COALESCE(minutes,0)) < 0',
    'made > attempted': 'fgm > fga OR fg3m > fg3a OR ftm > fta',
    'threes > field goals': 'fg3m > fgm',
    'REB ≠ OREB + DREB': 'oreb IS NOT NULL AND dreb IS NOT NULL AND reb <> oreb + dreb',
    'PTS ≠ 2·FGM + 3PM + FTM': 'pts <> 2 * fgm + fg3m + ftm',
    'minutes over 60': 'minutes > 60'
  };
  const impossible = Object.entries(rules).map(([name, where]) => ({ name, count: one(db, `SELECT COUNT(*) AS n FROM player_game WHERE ${where}`).n,
    examples: all(db, `SELECT pg.game_id AS game, g.game_date AS date, pg.player_id AS player FROM player_game pg JOIN game g USING(game_id) WHERE ${where.replace(/\b(fgm|fga|fg3m|fg3a|ftm|fta|oreb|dreb|reb|ast|pts|minutes)\b/g, 'pg.$1')} LIMIT 3`) }));

  // The same game stored twice: same date and the same two teams under different IDs.
  const pairs = new Map();
  for (const [id, ts] of byGame) { if (ts.length !== 2) continue; const k = `${ts[0].game_date}|${ts.map(t => t.team_id).sort().join('-')}`;
    if (!pairs.has(k)) pairs.set(k, []); pairs.get(k).push(id); }
  const duplicateGames = [...pairs].filter(([, ids]) => ids.length > 1).map(([k, ids]) => ({ date: k.split('|')[0], games: ids }));
  const teamTwiceSameDay = all(db, `SELECT g.game_date AS date, pg.team_id AS team, COUNT(DISTINCT g.game_id) AS games FROM player_game pg JOIN game g USING(game_id)
      GROUP BY 1, 2 HAVING games > 1`);

  // Identity.
  const playerTwoTeamsSameDay = all(db, `SELECT g.game_date AS date, pg.player_id AS player, COUNT(DISTINCT pg.team_id) AS teams FROM player_game pg JOIN game g USING(game_id)
      GROUP BY 1, 2 HAVING teams > 1`);
  const playerTwiceSameDay = all(db, `SELECT g.game_date AS date, pg.player_id AS player, COUNT(*) AS games FROM player_game pg JOIN game g USING(game_id)
      GROUP BY 1, 2 HAVING games > 1`);
  const missingNames = one(db, `SELECT COUNT(*) AS n FROM player WHERE name IS NULL OR TRIM(name) = ''`).n;
  const norm = n => String(n).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '');
  const names = new Map();
  for (const p of all(db, `SELECT player_id, name FROM player WHERE name IS NOT NULL`)) { const k = norm(p.name); if (!names.has(k)) names.set(k, []); names.get(k).push(p); }
  const sharedNames = [...names.values()].filter(ps => ps.length > 1).map(ps => ({ name: ps[0].name, ids: ps.map(p => p.player_id) }));
  const teams = all(db, `SELECT team_id, abbreviation FROM team ORDER BY abbreviation`);

  // Imports.
  // A few seconds on court rounds to 0 minutes: not an error; settlement counts these as played.
  const cameo = one(db, `SELECT COUNT(*) AS n, MAX(pts) AS pts, MAX(reb) AS reb, MAX(ast) AS ast FROM player_game
      WHERE (minutes IS NULL OR minutes = 0) AND (COALESCE(pts,0) + COALESCE(reb,0) + COALESCE(ast,0)) > 0`);
  const imports = all(db, `SELECT source, season_start_year AS season, season_type AS type, COUNT(*) AS runs, SUM(rows_received) AS received,
      SUM(rows_rejected) AS rejected, SUM(rows_inserted) AS inserted, SUM(rows_corrected) AS corrected FROM import_run GROUP BY 1, 2, 3 ORDER BY 2, 1`);
  const revisions = one(db, `SELECT COUNT(*) AS n FROM player_game_revision`).n;

  // Long gaps for a team inside a season (beyond 9 days: All-Star break is ~7).
  const gaps = [];
  for (const s of seasons) {
    for (const t of all(db, `SELECT DISTINCT pg.team_id AS team FROM player_game pg JOIN game g USING(game_id) WHERE g.season_start_year = ? AND g.season_type = ?`, s.season, s.type)) {
      const dates = all(db, `SELECT DISTINCT g.game_date AS d FROM player_game pg JOIN game g USING(game_id) WHERE pg.team_id = ? AND g.season_start_year = ? AND g.season_type = ? ORDER BY 1`, t.team, s.season, s.type).map(r => r.d);
      for (let i = 1; i < dates.length; i++) { const days = (Date.parse(dates[i]) - Date.parse(dates[i - 1])) / 86400000; if (days > 9) gaps.push({ season: s.season, team: t.team, from: dates[i - 1], to: dates[i], days }); }
    }
  }
  const abbr = new Map(teams.map(t => [t.team_id, t.abbreviation]));
  for (const list of [fewPlayers, oddMinutes, teamTwiceSameDay, gaps]) for (const x of list) if ('team' in x) x.team = abbr.get(x.team) ?? x.team;

  const problems = notTwoTeams.length + teamMismatch.length + fewPlayers.length + duplicateGames.length + teamTwiceSameDay.length +
    playerTwoTeamsSameDay.length + playerTwiceSameDay.length + impossible.reduce((s, r) => s + r.count, 0) + minutesMismatch.length + oddMinutes.length;
  return { seasons, teams: teams.length, players: one(db, 'SELECT COUNT(*) AS n FROM player').n, notTwoTeams, teamMismatch, fewPlayers, oddMinutes,
    minutesMismatch, impossible, duplicateGames, teamTwiceSameDay, playerTwoTeamsSameDay, playerTwiceSameDay, missingNames, sharedNames,
    imports, revisions, gaps, cameo, problems };
}

export function formatQuality(r) {
  const L = [];
  const line = (ok, text) => L.push(`- ${ok ? '✅' : '⚠️'} ${text}`);
  const ex = list => list.length ? ` (e.g. ${list.slice(0, 3).map(x => Object.values(x).join(' ')).join('; ')})` : '';
  L.push('# Data-quality report: historical box-score store', '');
  L.push(`**${r.problems === 0 ? 'No hard problems found.' : `${r.problems} hard problems found.`}** ${r.teams} teams, ${r.players} players.`, '');
  L.push('## Seasons', '', '| Season | Type | Games | Dates | Player-games | Players | Teams | DNP rows |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const s of r.seasons) L.push(`| ${s.season}-${String(s.season + 1).slice(2)} | ${s.type} | ${s.games} | ${s.first} → ${s.last} | ${s.playerGames} | ${s.players} | ${s.teams} | ${s.dnp} |`);
  L.push('', '## Games');
  line(!r.notTwoTeams.length, `Every game has exactly two teams: ${r.notTwoTeams.length} exceptions${ex(r.notTwoTeams)}`);
  line(!r.teamMismatch.length, `Teams match the game's home and away teams: ${r.teamMismatch.length} exceptions${ex(r.teamMismatch)}`);
  line(!r.fewPlayers.length, `Every team has at least 5 players with minutes: ${r.fewPlayers.length} exceptions${ex(r.fewPlayers)}`);
  line(!r.minutesMismatch.length, `Both teams played the same total minutes (±5 for rounding): ${r.minutesMismatch.length} exceptions${ex(r.minutesMismatch)}`);
  line(!r.oddMinutes.length, `Team minutes are 240 (+25 per overtime, ±5 for rounding): ${r.oddMinutes.length} exceptions${ex(r.oddMinutes)}`);
  line(!r.duplicateGames.length, `No game stored twice (NBA.com and ESPN IDs): ${r.duplicateGames.length} duplicates${ex(r.duplicateGames)}`);
  line(!r.teamTwiceSameDay.length, `No team plays twice on one day: ${r.teamTwiceSameDay.length} exceptions${ex(r.teamTwiceSameDay)}`);
  L.push('', '## Box scores');
  for (const i of r.impossible) line(!i.count, `${i.name}: ${i.count} rows${ex(i.examples)}`);
  L.push('', '## Identity');
  line(!r.playerTwoTeamsSameDay.length, `No player on two teams on one day: ${r.playerTwoTeamsSameDay.length}${ex(r.playerTwoTeamsSameDay)}`);
  line(!r.playerTwiceSameDay.length, `No player in two games on one day: ${r.playerTwiceSameDay.length}${ex(r.playerTwiceSameDay)}`);
  line(!r.missingNames, `Every player has a name: ${r.missingNames} without`);
  L.push(`- ℹ️ Seconds-long appearances (0 minutes after rounding, but a stat recorded): ${r.cameo.n} rows, at most ${r.cameo.pts ?? 0} points / ${r.cameo.reb ?? 0} rebounds / ${r.cameo.ast ?? 0} assists. Settlement counts them as played, like Betano.pt.`);
  L.push(`- ℹ️ Different players with the same name (kept apart by ID; worth knowing when matching Betano names): ${r.sharedNames.length}${r.sharedNames.length ? ' — ' + r.sharedNames.slice(0, 6).map(s => `${s.name} (${s.ids.join(', ')})`).join('; ') : ''}`);
  L.push('', '## Imports', '', '| Source | Season | Type | Runs | Rows received | Rejected | Inserted | Corrected |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const i of r.imports) L.push(`| ${i.source} | ${i.season} | ${i.type} | ${i.runs} | ${i.received} | ${i.rejected} | ${i.inserted} | ${i.corrected} |`);
  L.push('', `Corrections kept as revisions: ${r.revisions}.`, '', '## Long gaps (a team without a game for more than 9 days)');
  L.push(r.gaps.length ? r.gaps.slice(0, 15).map(g => `- ${g.season}: ${g.team} ${g.from} → ${g.to} (${g.days} days)`).join('\n') : '- None.');
  L.push('', 'Hard problems are the ⚠️ lines; ℹ️ lines are facts worth knowing, not errors.');
  return L.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { db: { type: 'string', default: 'data/history.sqlite' }, out: { type: 'string' } } });
  const store = openBoxScoreStore(values.db);
  try {
    const text = formatQuality(qualityReport(store.db));
    if (values.out) writeFileSync(values.out, text + '\n');
    console.log(text);
  } finally { store.close(); }
}
