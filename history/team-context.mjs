// Teammate-absence context for each player-game (NBA-16).
//
// For a team's game on date D, its "rotation" is every player who averaged at least
// ROTATION_MINUTES over the team's previous WINDOW games (absences count as 0 minutes).
// A rotation player missing from that game's box score, or listed with 0 minutes, is
// "absent". For each player in the game we add up what the absent teammates usually
// produce (their per-game averages over the games they played in the window).
//
// Rotation and averages use only games before D. Who is absent on D comes from D's box
// score: this stands in for the pre-game injury report ("lineup known"), so a late
// scratch would be known here earlier than in real life.

export const WINDOW = 10;
export const ROTATION_MINUTES = 15;
export const RETURNING_SEASON_MINUTES = 24;
const STATS = ['minutes', 'pts', 'reb', 'ast', 'fg3m'];

const empty = () => Object.fromEntries(STATS.map(stat => [stat, 0]));

export function buildTeamContext(store) {
  const rows = store.db.prepare(`SELECT pg.game_id, pg.team_id, pg.player_id, pg.minutes, pg.pts, pg.reb,
      pg.ast, pg.fg3m, g.game_date, g.season_start_year
    FROM player_game pg JOIN game g USING(game_id)
    WHERE g.season_type = 'Regular Season'
    ORDER BY pg.team_id, g.game_date, pg.game_id`).all();

  // team -> ordered games -> players who appeared with minutes > 0
  const teams = new Map();
  for (const row of rows) {
    if (!teams.has(row.team_id)) teams.set(row.team_id, []);
    const games = teams.get(row.team_id);
    let game = games.at(-1);
    if (!game || game.gameId !== row.game_id) {
      game = { gameId: row.game_id, date: row.game_date, season: row.season_start_year, players: new Map() };
      games.push(game);
    }
    if (row.minutes > 0) game.players.set(row.player_id, row);
  }

  const context = new Map(); // `${gameId}:${playerId}` -> features
  for (const games of teams.values()) {
    games.forEach((game, index) => {
      const window = games.slice(Math.max(0, index - WINDOW), index).filter(prior => prior.season === game.season);
      const seasonSoFar = games.slice(0, index).filter(prior => prior.season === game.season);
      const usual = averages(window, window.length);
      const seasonUsual = averages(seasonSoFar, seasonSoFar.length);
      const rotation = [...usual].filter(([, avg]) => avg.minutesAll >= ROTATION_MINUTES).map(([id]) => id);
      const absent = rotation.filter(id => !game.players.has(id));
      // Returning: back in today's box score, not in the recent rotation, but a big-minutes
      // player over the season so far (e.g. back from injury).
      const returning = [...game.players.keys()].filter(id => !rotation.includes(id) &&
        (seasonUsual.get(id)?.perGame.minutes ?? 0) >= RETURNING_SEASON_MINUTES);
      for (const playerId of game.players.keys()) {
        const missing = empty();
        for (const id of absent) if (id !== playerId) add(missing, usual.get(id).perGame);
        const back = empty();
        for (const id of returning) if (id !== playerId) add(back, seasonUsual.get(id).perGame);
        context.set(`${game.gameId}:${playerId}`, {
          windowGames: window.length,
          rotationSize: rotation.length,
          absentCount: absent.filter(id => id !== playerId).length,
          missing,
          returningCount: returning.filter(id => id !== playerId).length,
          returning: back,
          ownRecentMinutes: usual.get(playerId)?.minutesAll ?? 0
        });
      }
    });
  }
  return context;
}

function averages(games, count) {
  const totals = new Map();
  for (const game of games) {
    for (const [id, row] of game.players) {
      const entry = totals.get(id) ?? { played: 0, sums: empty() };
      entry.played++;
      for (const stat of STATS) entry.sums[stat] += row[stat] ?? 0;
      totals.set(id, entry);
    }
  }
  const result = new Map();
  for (const [id, { played, sums }] of totals) {
    result.set(id, {
      minutesAll: count ? sums.minutes / count : 0,
      perGame: Object.fromEntries(STATS.map(stat => [stat, sums[stat] / played]))
    });
  }
  return result;
}

function add(target, source) {
  for (const stat of STATS) target[stat] += source[stat];
}

// Sum of the market's components, e.g. PRA = pts + reb + ast.
const COMPONENTS = { PTS: ['pts'], REB: ['reb'], AST: ['ast'], '3PT': ['fg3m'],
  PR: ['pts', 'reb'], PA: ['pts', 'ast'], RA: ['reb', 'ast'], PRA: ['pts', 'reb', 'ast'] };
export const marketStat = (stats, market) => COMPONENTS[market].reduce((sum, key) => sum + stats[key], 0);

// Regression inputs for one market. Order matters: it must match FEATURE_NAMES.
export const FEATURE_NAMES = ['intercept', 'missingStat', 'missingMinutes', 'missingStat x ownShare',
  'returningStat', 'forecast'];
export function featureVector(ctx, market, forecast) {
  const share = Math.min(ctx.ownRecentMinutes, 48) / 36;
  const missingStat = marketStat(ctx.missing, market);
  return [1, missingStat, ctx.missing.minutes, missingStat * share, marketStat(ctx.returning, market), forecast];
}
