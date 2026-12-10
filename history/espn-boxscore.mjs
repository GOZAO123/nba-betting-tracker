// ESPN box scores as a second results source (NBA-25).
//
// NBA.com stats don't answer requests from cloud servers (GitHub Actions probe, 8 Dec 2026),
// but ESPN does. This turns ESPN's game summary into the same rows parseLeagueGameLog makes,
// so the store, features and models don't change.
//
// Identity: ESPN has its own player and team IDs. Teams are matched to the store by
// abbreviation; players by normalised name, preferring the player's team. A player the store
// has never seen gets a reserved ID (ESPN_ID_BASE + ESPN athlete ID) instead of being dropped.
// Games are keyed "E<ESPN event id>". A game already in the store from NBA.com (same date and
// teams) is skipped, so the two sources never double count.

import { normaliseName } from '../odds/betano-lines.mjs';
import espnInjuries from '../functions/espn-injuries.js';

export const ESPN_ID_BASE = 9_000_000_000;
const { TEAM_ALIASES } = espnInjuries;
const SEASON_TYPES = { 2: 'Regular Season', 3: 'Playoffs', 5: 'PlayIn' };
const KEYS = {
  minutes: 'minutes', points: 'pts', rebounds: 'reb', assists: 'ast', turnovers: 'tov', steals: 'stl',
  blocks: 'blk', offensiveRebounds: 'oreb', defensiveRebounds: 'dreb', fouls: 'pf', plusMinus: 'plusMinus'
};
const PAIRS = {
  'fieldGoalsMade-fieldGoalsAttempted': ['fgm', 'fga'],
  'threePointFieldGoalsMade-threePointFieldGoalsAttempted': ['fg3m', 'fg3a'],
  'freeThrowsMade-freeThrowsAttempted': ['ftm', 'fta']
};

const integer = text => /^[+-]?\d+$/.test(String(text ?? '').trim()) ? Number(String(text).trim()) : null;
const usDate = iso => new Date(Date.parse(iso) - 12 * 3600000).toISOString().slice(0, 10);
const abbreviation = team => { const a = String(team?.abbreviation ?? '').toUpperCase(); return TEAM_ALIASES[a] ?? a; };

// Lookups from the store: team ID by abbreviation, player ID by normalised name (with team).
export function storeIdentity(store) {
  const teams = new Map(store.db.prepare('SELECT team_id, abbreviation FROM team').all().map(t => [t.abbreviation, t.team_id]));
  const byName = new Map();
  const rows = store.db.prepare(`SELECT p.player_id, p.name, pg.team_id, MAX(g.game_date) last_date
    FROM player p JOIN player_game pg USING(player_id) JOIN game g USING(game_id) GROUP BY p.player_id, pg.team_id`).all();
  for (const row of rows) {
    const key = normaliseName(row.name);
    const list = byName.get(key) ?? [];
    list.push(row);
    byName.set(key, list);
  }
  return {
    teamId: abbr => teams.get(abbr) ?? null,
    playerId(name, teamId) {
      const list = byName.get(normaliseName(name)) ?? [];
      const ids = new Set(list.map(r => r.player_id));
      if (ids.size === 1) return [...ids][0];
      const sameTeam = new Set(list.filter(r => r.team_id === teamId).map(r => r.player_id));
      return sameTeam.size === 1 ? [...sameTeam][0] : null;   // ambiguous or unknown
    },
    hasGame: (date, a, b) => Boolean(store.db.prepare(`SELECT 1 FROM game WHERE game_date = ? AND
      ((home_team_id = ? AND away_team_id = ?) OR (home_team_id = ? AND away_team_id = ?))`).get(date, a, b, b, a))
  };
}

// One finished ESPN game -> { parameters, columns, rows, rejected } like parseLeagueGameLog.
export function parseEspnSummary(summary, identity) {
  const competition = summary?.header?.competitions?.[0];
  const eventId = String(summary?.header?.id ?? competition?.id ?? '');
  const status = competition?.status?.type;
  if (!/^\d+$/.test(eventId)) throw new Error('ESPN summary has no event id.');
  if (!(status?.completed === true || status?.name === 'STATUS_FINAL')) return { skipped: 'not final', eventId };
  const seasonType = SEASON_TYPES[summary.header.season?.type];
  if (!seasonType) return { skipped: 'season type', eventId };
  const seasonStartYear = Number(summary.header.season?.year) - 1;
  const gameDate = usDate(competition.date);
  const neutral = competition.neutralSite === true;
  const sides = new Map((competition.competitors ?? []).map(c => [String(c.team?.id ?? c.id), { homeAway: c.homeAway, abbr: abbreviation(c.team) }]));
  const teamBlocks = summary?.boxscore?.players ?? [];
  if (teamBlocks.length !== 2 || sides.size !== 2) throw new Error(`ESPN game ${eventId}: expected two teams.`);
  const teamIds = teamBlocks.map(block => identity.teamId(abbreviation(block.team)));
  if (teamIds.some(id => !id)) throw new Error(`ESPN game ${eventId}: team not in the store (${teamBlocks.map(b => b.team?.abbreviation).join(', ')}).`);
  if (identity.hasGame(gameDate, teamIds[0], teamIds[1])) return { skipped: 'already in the store', eventId };

  const rows = [];
  const rejected = [];
  const newPlayers = [];
  teamBlocks.forEach((block, side) => {
    const stats = block.statistics?.[0];
    const keys = stats?.keys ?? [];
    const teamId = teamIds[side];
    const opponentTeamId = teamIds[1 - side];
    const espnTeam = sides.get(String(block.team?.id));
    const venue = neutral ? 'neutral' : espnTeam?.homeAway === 'home' ? 'home' : 'away';
    for (const [index, entry] of (stats?.athletes ?? []).entries()) {
      if (entry.didNotPlay || !Array.isArray(entry.stats) || entry.stats.length === 0) continue;   // NBA.com lists players who played
      const name = String(entry.athlete?.displayName ?? '').trim();
      const values = {};
      const problems = [];
      keys.forEach((key, i) => {
        if (PAIRS[key]) {
          const [made, attempted] = String(entry.stats[i] ?? '').split('-').map(integer);
          values[PAIRS[key][0]] = made; values[PAIRS[key][1]] = attempted;
          if (made === null || attempted === null) problems.push(key);
        } else if (KEYS[key]) {
          values[KEYS[key]] = integer(entry.stats[i]);
          if (values[KEYS[key]] === null && key !== 'plusMinus') problems.push(key);
        }
      });
      // Not marked "did not play" but 0 minutes: on court for seconds. Kept, as NBA.com does, because
      // Betano.pt lets a player bet stand when the player took the court at all (owner, 10 Dec 2026).
      if (values.reb !== values.oreb + values.dreb) problems.push('REB!=OREB+DREB');
      let playerId = identity.playerId(name, teamId);
      let isNew = false;
      if (!playerId) {
        const espnId = Number(entry.athlete?.id);
        if (!Number.isSafeInteger(espnId) || espnId <= 0) problems.push('athlete id');
        else { playerId = ESPN_ID_BASE + espnId; isNew = true; }
      }
      if (problems.length) { rejected.push({ index, name, reasons: problems }); continue; }
      if (isNew) newPlayers.push(name);
      rows.push({
        gameId: `E${eventId}`, seasonStartYear, seasonType, gameDate, playerId, playerName: name,
        teamId, teamAbbreviation: abbreviation(block.team), opponentTeamId,
        opponentAbbreviation: abbreviation(teamBlocks[1 - side].team), venue,
        minutes: values.minutes, fgm: values.fgm, fga: values.fga, fg3m: values.fg3m, fg3a: values.fg3a,
        ftm: values.ftm, fta: values.fta, oreb: values.oreb, dreb: values.dreb, reb: values.reb, ast: values.ast,
        stl: values.stl, blk: values.blk, tov: values.tov, pf: values.pf, pts: values.pts, plusMinus: values.plusMinus ?? null
      });
    }
  });
  return {
    eventId, gameDate, newPlayers,
    parsed: { parameters: { season: `${seasonStartYear}-${String((seasonStartYear + 1) % 100).padStart(2, '0')}`, seasonType },
      columns: ['ESPN summary'], rows, rejected }
  };
}
