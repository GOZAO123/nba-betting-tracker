// Turn stored box scores into the `appearances` input that
// player-statistical-features.mjs expects, for retrospective backtests.
//
// Timing rule for completed games (agreed 8 Dec 2026): a forecast for a game on US
// date D may use only games on earlier dates. NBA box scores give a date, not a
// finish time, so we use conservative bounds:
//   - a game on date D is treated as completed at D+1 09:00 UTC (every NBA game,
//     including West Coast late games and overtime, is over by then);
//   - the forecast cutoff for a game on date D is D 16:00 UTC (before the earliest
//     regular NBA tip-offs, including European games).
// So a game the night before (back-to-back) is included and same-day games are not.
// This is a retrospective rule; prospective forecasts keep their strict timestamps.

const HOUR = 3600000;
const COMPLETION_OFFSET = 33 * HOUR;
const CUTOFF_OFFSET = 16 * HOUR;

export const athleteKey = playerId => `nba-player-${playerId}`;
export const teamKey = teamId => `nba-team-${teamId}`;
export const gameKey = gameId => `nba-game-${gameId}`;

function dayStart(gameDate) {
  const value = Date.parse(gameDate + 'T00:00:00Z');
  if (!Number.isFinite(value)) throw new TypeError(`Invalid game date ${gameDate}.`);
  return value;
}

export function forecastCutoff(gameDate) {
  return dayStart(gameDate) + CUTOFF_OFFSET;
}

export function toAppearance(row) {
  const date = dayStart(row.game_date);
  const played = row.minutes === null ? true : row.minutes > 0;
  return {
    id: gameKey(row.game_id),
    athleteId: athleteKey(row.player_id),
    teamId: teamKey(row.team_id),
    opponentId: teamKey(row.opponent_team_id),
    venue: row.venue,
    season: row.season_start_year + 1,
    date,
    completedAt: date + COMPLETION_OFFSET,
    completed: true,
    played,
    stats: played
      ? { PTS: row.pts, REB: row.reb, AST: row.ast, '3PT': row.fg3m, MIN: row.minutes }
      : null
  };
}

// All appearances for a player, plus the cutoff to use for one of their games.
export function playerHistory(store, playerId) {
  const rows = store.playerGames(playerId);
  return {
    athleteId: athleteKey(playerId),
    appearances: rows.map(toAppearance),
    games: rows.map(row => ({
      gameId: row.game_id, gameDate: row.game_date, season: row.season_start_year + 1,
      seasonType: row.season_type, teamId: teamKey(row.team_id), cutoff: forecastCutoff(row.game_date)
    }))
  };
}
