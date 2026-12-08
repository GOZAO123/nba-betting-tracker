// Parse the NBA.com stats "leaguegamelog" response (player mode) into normalized
// player-game rows. This is the same endpoint the nba_api Python package wraps as
// LeagueGameLog; one response holds every player box score for a season.
//
// Columns are looked up by header name, never by position, so a reordered response
// still parses and a missing column fails loudly.

const REQUIRED = [
  'SEASON_ID', 'PLAYER_ID', 'PLAYER_NAME', 'TEAM_ID', 'TEAM_ABBREVIATION', 'GAME_ID',
  'GAME_DATE', 'MATCHUP', 'MIN', 'FGM', 'FGA', 'FG3M', 'FG3A', 'FTM', 'FTA',
  'OREB', 'DREB', 'REB', 'AST', 'STL', 'BLK', 'TOV', 'PF', 'PTS'
];
const OPTIONAL = ['PLUS_MINUS'];
const SEASON_TYPES = { 1: 'Pre Season', 2: 'Regular Season', 3: 'All Star', 4: 'Playoffs', 5: 'PlayIn', 6: 'NBA Cup' };
const MONTHS = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const COUNT_FIELDS = {
  fgm: 'FGM', fga: 'FGA', fg3m: 'FG3M', fg3a: 'FG3A', ftm: 'FTM', fta: 'FTA',
  oreb: 'OREB', dreb: 'DREB', reb: 'REB', ast: 'AST', stl: 'STL', blk: 'BLK',
  tov: 'TOV', pf: 'PF', pts: 'PTS'
};

export class GameLogFormatError extends Error {}

function fail(message) {
  throw new GameLogFormatError(message);
}

// "2024-10-22", "2024-10-22T00:00:00" or "OCT 22, 2024" -> "2024-10-22".
export function parseGameDate(value) {
  if (typeof value !== 'string') return null;
  let match = /^(\d{4})-(\d{2})-(\d{2})(?:T00:00:00)?$/.exec(value);
  let parts = match && [Number(match[1]), Number(match[2]), Number(match[3])];
  if (!parts) {
    match = /^([A-Z]{3}) (\d{1,2}), (\d{4})$/.exec(value.trim().toUpperCase());
    parts = match && MONTHS[match[1]] && [Number(match[3]), MONTHS[match[1]], Number(match[2])];
  }
  if (!parts) return null;
  const [year, month, day] = parts;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

// "LAL vs. GSW" = home game against GSW; "LAL @ GSW" = away game at GSW.
export function parseMatchup(value, teamAbbreviation) {
  const match = typeof value === 'string' && /^([A-Z]{2,4}) (vs\.|@) ([A-Z]{2,4})$/.exec(value.trim());
  if (!match || match[1] !== teamAbbreviation || match[3] === match[1]) return null;
  return { venue: match[2] === '@' ? 'away' : 'home', opponentAbbreviation: match[3] };
}

// "2024-25" -> 2025 (the season's ending year, as the feature engine expects).
export function seasonEndingYear(label) {
  const match = typeof label === 'string' && /^(\d{4})-(\d{2})$/.exec(label);
  if (!match) return null;
  const start = Number(match[1]);
  return (start + 1) % 100 === Number(match[2]) ? start + 1 : null;
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function minutes(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 && value <= 80 ? value : NaN;
  const match = typeof value === 'string' && /^(\d{1,2}):([0-5]\d)$/.exec(value);
  return match ? Number(match[1]) + Number(match[2]) / 60 : NaN;
}

export function parseLeagueGameLog(payload) {
  const resultSet = (payload?.resultSets ?? []).find(set => set?.name === 'LeagueGameLog') ??
    (payload?.resultSet?.name === 'LeagueGameLog' ? payload.resultSet : null);
  if (!resultSet || !Array.isArray(resultSet.headers) || !Array.isArray(resultSet.rowSet)) {
    fail('Response has no LeagueGameLog result set.');
  }
  const column = Object.fromEntries(resultSet.headers.map((name, index) => [name, index]));
  const missing = REQUIRED.filter(name => !(name in column));
  if (missing.length) fail('LeagueGameLog is missing columns: ' + missing.join(', '));
  if (!('PLAYER_ID' in column)) fail('Expected a player game log (player_or_team=P).');

  const parameters = payload.parameters ?? {};
  const rejected = [];
  const rows = [];
  resultSet.rowSet.forEach((raw, index) => {
    const get = name => (name in column ? raw[column[name]] : undefined);
    const problems = [];
    const seasonId = String(get('SEASON_ID') ?? '');
    const gameDate = parseGameDate(get('GAME_DATE'));
    const team = get('TEAM_ABBREVIATION');
    const matchup = parseMatchup(get('MATCHUP'), team);
    const min = minutes(get('MIN'));
    const stats = Object.fromEntries(Object.entries(COUNT_FIELDS).map(([key, name]) => [key, count(get(name))]));
    if (!/^\d{5}$/.test(seasonId)) problems.push('SEASON_ID');
    if (!/^\d{10}$/.test(String(get('GAME_ID') ?? ''))) problems.push('GAME_ID');
    if (!Number.isSafeInteger(get('PLAYER_ID')) || get('PLAYER_ID') <= 0) problems.push('PLAYER_ID');
    if (!Number.isSafeInteger(get('TEAM_ID')) || get('TEAM_ID') <= 0) problems.push('TEAM_ID');
    if (!gameDate) problems.push('GAME_DATE');
    if (!matchup) problems.push('MATCHUP');
    if (Number.isNaN(min)) problems.push('MIN');
    for (const [key, name] of Object.entries(COUNT_FIELDS)) {
      if (get(name) !== null && stats[key] === null) problems.push(name);
    }
    if (stats.reb !== null && stats.oreb !== null && stats.dreb !== null && stats.reb !== stats.oreb + stats.dreb) {
      problems.push('REB!=OREB+DREB');
    }
    if (problems.length) {
      rejected.push({ index, reasons: problems });
      return;
    }
    const plusMinus = get('PLUS_MINUS');
    rows.push({
      gameId: get('GAME_ID'),
      seasonStartYear: Number(seasonId.slice(1)),
      seasonType: SEASON_TYPES[seasonId[0]] ?? 'Unknown',
      gameDate,
      playerId: get('PLAYER_ID'),
      playerName: typeof get('PLAYER_NAME') === 'string' ? get('PLAYER_NAME') : null,
      teamId: get('TEAM_ID'),
      teamAbbreviation: team,
      opponentAbbreviation: matchup.opponentAbbreviation,
      venue: matchup.venue,
      minutes: min,
      ...stats,
      plusMinus: Number.isFinite(plusMinus) ? plusMinus : null
    });
  });

  resolveOpponents(rows, rejected);
  markNeutralSites(rows);
  return {
    parameters: {
      season: typeof parameters.Season === 'string' ? parameters.Season : null,
      seasonType: typeof parameters.SeasonType === 'string' ? parameters.SeasonType : null
    },
    columns: [...REQUIRED, ...OPTIONAL.filter(name => name in column)],
    rows: rows.filter(row => row.opponentTeamId !== undefined),
    rejected
  };
}

// Neutral-site games (international games, NBA Cup knockout rounds) list both teams
// as away ("DET @ DAL" and "DAL @ DET"). When both teams of a game report the same
// venue, neither is the home team.
function markNeutralSites(rows) {
  const venues = new Map();
  for (const row of rows) {
    if (!venues.has(row.gameId)) venues.set(row.gameId, new Map());
    venues.get(row.gameId).set(row.teamId, row.venue);
  }
  for (const row of rows) {
    const teams = [...venues.get(row.gameId).values()];
    if (teams.length === 2 && teams[0] === teams[1]) row.venue = 'neutral';
  }
}

// The opponent's team ID comes from the other team's rows in the same game.
function resolveOpponents(rows, rejected) {
  const teamsByGame = new Map();
  for (const row of rows) {
    if (!teamsByGame.has(row.gameId)) teamsByGame.set(row.gameId, new Map());
    teamsByGame.get(row.gameId).set(row.teamAbbreviation, row.teamId);
  }
  rows.forEach((row, index) => {
    const teams = teamsByGame.get(row.gameId);
    const opponentId = teams.get(row.opponentAbbreviation);
    if (teams.size > 2 || opponentId === undefined || opponentId === row.teamId) {
      rejected.push({ gameId: row.gameId, playerId: row.playerId, reasons: ['OPPONENT_UNRESOLVED'] });
      return;
    }
    rows[index].opponentTeamId = opponentId;
  });
}
