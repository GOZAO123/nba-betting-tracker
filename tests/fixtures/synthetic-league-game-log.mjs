// SYNTHETIC test data shaped like the NBA.com LeagueGameLog response.
// Player, team and game IDs and all numbers are invented; none are real NBA records.

export const HEADERS = ['SEASON_ID', 'PLAYER_ID', 'PLAYER_NAME', 'NICKNAME', 'TEAM_ID',
  'TEAM_ABBREVIATION', 'TEAM_NAME', 'GAME_ID', 'GAME_DATE', 'MATCHUP', 'WL', 'MIN', 'FGM', 'FGA',
  'FG_PCT', 'FG3M', 'FG3A', 'FG3_PCT', 'FTM', 'FTA', 'FT_PCT', 'OREB', 'DREB', 'REB', 'AST', 'STL',
  'BLK', 'TOV', 'PF', 'PTS', 'PLUS_MINUS', 'FANTASY_PTS', 'VIDEO_AVAILABLE'];

export const TEAMS = {
  AAA: { id: 1990000001, name: 'Synthetic Alphas' },
  BBB: { id: 1990000002, name: 'Synthetic Betas' }
};

// One box-score line. Overrides use header names.
export function line({ game, date, team, opponent, home, player, name = `Test Player ${player}`,
  season = '22099', min = 30, pts = 20, oreb = 1, dreb = 4, ast = 5, fg3m = 2, ...rest }) {
  const values = {
    SEASON_ID: season, PLAYER_ID: player, PLAYER_NAME: name, NICKNAME: null,
    TEAM_ID: TEAMS[team].id, TEAM_ABBREVIATION: team, TEAM_NAME: TEAMS[team].name,
    GAME_ID: game, GAME_DATE: date, MATCHUP: `${team} ${home ? 'vs.' : '@'} ${opponent}`, WL: 'W',
    MIN: min, FGM: 7, FGA: 15, FG_PCT: 0.467, FG3M: fg3m, FG3A: 5, FG3_PCT: 0.4, FTM: 4, FTA: 5,
    FT_PCT: 0.8, OREB: oreb, DREB: dreb, REB: oreb + dreb, AST: ast, STL: 1, BLK: 0, TOV: 2, PF: 3,
    PTS: pts, PLUS_MINUS: 5, FANTASY_PTS: 40.1, VIDEO_AVAILABLE: 1, ...rest
  };
  return values;
}

// A run of games between AAA and BBB, one player per team, alternating home team.
// Player 1990100001 (AAA) scores 10 + game number.
export function season({ games = 25, start = '2099-10-20', spacingDays = 2, backToBackAt = [] } = {}) {
  const lines = [];
  let day = Date.parse(start + 'T00:00:00Z');
  for (let n = 1; n <= games; n++) {
    const date = new Date(day).toISOString().slice(0, 10);
    const game = String(29900000 + n).padStart(10, '0');
    const aaaHome = n % 2 === 1;
    lines.push(line({ game, date, team: 'AAA', opponent: 'BBB', home: aaaHome, player: 1990100001, pts: 10 + n }));
    lines.push(line({ game, date, team: 'BBB', opponent: 'AAA', home: !aaaHome, player: 1990200001, pts: 15 }));
    day += (backToBackAt.includes(n) ? 1 : spacingDays) * 86400000;
  }
  return lines;
}

export function payload(lines, { headers = HEADERS, season = '2099-00', seasonType = 'Regular Season' } = {}) {
  return {
    resource: 'leaguegamelog',
    parameters: { Season: season, SeasonType: seasonType, PlayerOrTeam: 'P', LeagueID: '00' },
    resultSets: [{ name: 'LeagueGameLog', headers, rowSet: lines.map(values => headers.map(name => values[name])) }]
  };
}

export const bytes = value => new TextEncoder().encode(JSON.stringify(value));
