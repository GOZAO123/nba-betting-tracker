// Game-level context for each team-game (NBA-16, step 2): rest, opponent defence and pace.
// Everything uses only the same season's earlier games, so it is known before tip-off.
//
//   rest          days since the team's previous game (1 = back-to-back), for both teams
//   opponent      what the opponent has allowed per game in each stat so far this season,
//                 divided by the league average per team-game so far (1 = average)
//   pace          estimated possessions per game for both teams so far, averaged and
//                 divided by the league average (1 = average pace)
// Until a team has MIN_GAMES earlier games, its ratios are 1 (no information).

export const MIN_GAMES = 5;
const STATS = ['pts', 'reb', 'ast', 'fg3m'];

// Standard possessions estimate for one team's box score.
const possessions = t => t.fga - t.oreb + t.tov + 0.44 * t.fta;

export function buildGameContext(store) {
  const rows = store.db.prepare(`SELECT pg.game_id, pg.team_id, pg.opponent_team_id, pg.venue,
      g.game_date, g.season_start_year, SUM(pg.pts) pts, SUM(pg.reb) reb, SUM(pg.ast) ast, SUM(pg.fg3m) fg3m,
      SUM(pg.fga) fga, SUM(pg.fta) fta, SUM(pg.oreb) oreb, SUM(pg.tov) tov
    FROM player_game pg JOIN game g USING(game_id)
    WHERE g.season_type = 'Regular Season'
    GROUP BY pg.game_id, pg.team_id ORDER BY g.game_date, pg.game_id, pg.team_id`).all().map(row => ({ ...row }));

  const bySeason = new Map();
  for (const row of rows) {
    if (!bySeason.has(row.season_start_year)) bySeason.set(row.season_start_year, []);
    bySeason.get(row.season_start_year).push(row);
  }

  const context = new Map(); // `${gameId}:${teamId}` -> features
  for (const seasonRows of bySeason.values()) {
    const team = new Map();     // teamId -> running totals
    const league = { games: 0, poss: 0, ...Object.fromEntries(STATS.map(s => [s, 0])) };
    const get = id => {
      if (!team.has(id)) team.set(id, { games: 0, lastDate: null, poss: 0, allowed: Object.fromEntries(STATS.map(s => [s, 0])) });
      return team.get(id);
    };
    // Process one date at a time so same-day games never see each other.
    let i = 0;
    while (i < seasonRows.length) {
      const date = seasonRows[i].game_date;
      const today = [];
      while (i < seasonRows.length && seasonRows[i].game_date === date) today.push(seasonRows[i++]);
      const byKey = new Map(today.map(row => [`${row.game_id}:${row.team_id}`, row]));
      for (const row of today) {
        const own = get(row.team_id);
        const opp = get(row.opponent_team_id);
        const leaguePace = league.games ? league.poss / league.games : null;
        const ratio = (sum, games, leagueSum) => games >= MIN_GAMES && league.games
          ? (sum / games) / (leagueSum / league.games) : 1;
        const pace = t => t.games >= MIN_GAMES && leaguePace ? (t.poss / t.games) / leaguePace : 1;
        context.set(`${row.game_id}:${row.team_id}`, {
          restDays: own.lastDate ? days(own.lastDate, date) : null,
          opponentRestDays: opp.lastDate ? days(opp.lastDate, date) : null,
          venue: row.venue,
          opponentAllowed: Object.fromEntries(STATS.map(s => [s, ratio(opp.allowed[s], opp.games, league[s])])),
          pace: (pace(own) + pace(opp)) / 2,
          ownGames: own.games, opponentGames: opp.games
        });
      }
      // Now add today's games to the running totals.
      for (const row of today) {
        const opponentRow = byKey.get(`${row.game_id}:${row.opponent_team_id}`);
        const own = get(row.team_id);
        own.games++;
        own.lastDate = date;
        own.poss += opponentRow ? (possessions(row) + possessions(opponentRow)) / 2 : possessions(row);
        // Allowed by this team = what the opponent scored against it.
        if (opponentRow) for (const s of STATS) own.allowed[s] += opponentRow[s];
        league.games++;
        league.poss += opponentRow ? (possessions(row) + possessions(opponentRow)) / 2 : possessions(row);
        for (const s of STATS) league[s] += row[s];
      }
    }
  }
  return context;
}

function days(from, to) {
  return Math.round((Date.parse(to + 'T00:00:00Z') - Date.parse(from + 'T00:00:00Z')) / 86400000);
}

const COMPONENTS = { PTS: ['pts'], REB: ['reb'], AST: ['ast'], '3PT': ['fg3m'],
  PR: ['pts', 'reb'], PA: ['pts', 'ast'], RA: ['reb', 'ast'], PRA: ['pts', 'reb', 'ast'] };

// Opponent factor for a market: the average of its components' ratios.
export function opponentFactor(ctx, market) {
  const parts = COMPONENTS[market];
  return parts.reduce((sum, key) => sum + ctx.opponentAllowed[key], 0) / parts.length;
}

// Extra regression terms per feature group, each scaled by the M3 forecast so the
// effect is proportional (a tired or fast-paced game moves big scorers more).
export const GROUPS = {
  rest: {
    names: ['back-to-back x forecast', 'opponent back-to-back x forecast', '3+ days rest x forecast'],
    terms: (ctx, market, f) => [
      ctx.restDays === 1 ? f : 0, ctx.opponentRestDays === 1 ? f : 0, ctx.restDays >= 3 ? f : 0
    ]
  },
  opponent: {
    names: ['(opponent allowed - 1) x forecast'],
    terms: (ctx, market, f) => [(opponentFactor(ctx, market) - 1) * f]
  },
  pace: {
    names: ['(pace - 1) x forecast'],
    terms: (ctx, market, f) => [(ctx.pace - 1) * f]
  },
  venue: {
    names: ['home x forecast', 'away x forecast'],
    terms: (ctx, market, f) => [ctx.venue === 'home' ? f : 0, ctx.venue === 'away' ? f : 0]
  }
};
