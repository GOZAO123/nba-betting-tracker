// Local SQLite store for real NBA player box scores (Node 22 built-in node:sqlite,
// no dependencies). Every import keeps the raw response file, its SHA-256 and the
// time it was fetched. Re-importing the same data changes nothing; a changed box
// score is updated and the previous values are kept in player_game_revision.

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_VERSION = 2;
const STAT_COLUMNS = ['minutes', 'fgm', 'fga', 'fg3m', 'fg3a', 'ftm', 'fta', 'oreb', 'dreb',
  'reb', 'ast', 'stl', 'blk', 'tov', 'pf', 'pts', 'plus_minus'];
const ROW_TO_COLUMN = { plusMinus: 'plus_minus' };

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS import_run(
    id INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    season_start_year INTEGER NOT NULL,
    season_type TEXT NOT NULL,
    fetched_at TEXT NOT NULL,
    imported_at TEXT NOT NULL,
    raw_sha256 TEXT NOT NULL,
    raw_bytes INTEGER NOT NULL,
    raw_path TEXT,
    rows_received INTEGER NOT NULL,
    rows_rejected INTEGER NOT NULL,
    rows_inserted INTEGER NOT NULL,
    rows_unchanged INTEGER NOT NULL,
    rows_corrected INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team(
    team_id INTEGER PRIMARY KEY,
    abbreviation TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS player(
    player_id INTEGER PRIMARY KEY,
    name TEXT
  );
  CREATE TABLE IF NOT EXISTS game(
    game_id TEXT PRIMARY KEY,
    season_start_year INTEGER NOT NULL,
    season_type TEXT NOT NULL,
    game_date TEXT NOT NULL,
    home_team_id INTEGER REFERENCES team,  -- both NULL for a neutral-site game
    away_team_id INTEGER REFERENCES team
  );
  CREATE TABLE IF NOT EXISTS player_game(
    game_id TEXT NOT NULL REFERENCES game,
    player_id INTEGER NOT NULL REFERENCES player,
    team_id INTEGER NOT NULL REFERENCES team,
    opponent_team_id INTEGER NOT NULL REFERENCES team,
    venue TEXT NOT NULL CHECK (venue IN ('home','away','neutral')),
    ${STAT_COLUMNS.map(name => `${name} ${name === 'minutes' || name === 'plus_minus' ? 'REAL' : 'INTEGER'}`).join(',\n    ')},
    import_run_id INTEGER NOT NULL REFERENCES import_run,
    PRIMARY KEY(game_id, player_id)
  );
  CREATE INDEX IF NOT EXISTS player_game_player ON player_game(player_id, game_id);
  CREATE INDEX IF NOT EXISTS game_date ON game(game_date);
  CREATE TABLE IF NOT EXISTS player_game_revision(
    game_id TEXT NOT NULL,
    player_id INTEGER NOT NULL,
    replaced_by_run_id INTEGER NOT NULL REFERENCES import_run,
    previous_run_id INTEGER NOT NULL REFERENCES import_run,
    previous_values TEXT NOT NULL
  );
`;

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function openBoxScoreStore(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version === 0) {
    db.exec(SCHEMA + `PRAGMA user_version = ${SCHEMA_VERSION};`);
  } else if (version === 1) {
    migrateFromVersion1(db);
  } else if (version !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`Unsupported store schema version ${version}.`);
  }
  return new BoxScoreStore(db);
}

// Version 2 allows venue 'neutral'. SQLite can't change a CHECK constraint in place,
// so the player_game table is rebuilt with its rows copied unchanged.
function migrateFromVersion1(db) {
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE');
  try {
    const before = db.prepare('SELECT COUNT(*) AS n FROM player_game').get().n;
    db.exec(`ALTER TABLE player_game RENAME TO player_game_v1;
      DROP INDEX IF EXISTS player_game_player;`);
    db.exec(SCHEMA);
    db.exec(`INSERT INTO player_game SELECT * FROM player_game_v1; DROP TABLE player_game_v1;`);
    const after = db.prepare('SELECT COUNT(*) AS n FROM player_game').get().n;
    if (after !== before) throw new Error('Migration changed the number of box scores.');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT`);
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}

class BoxScoreStore {
  constructor(db) {
    this.db = db;
  }

  close() {
    this.db.close();
  }

  // parsed: output of parseLeagueGameLog. raw: the exact response bytes.
  importGameLog({ parsed, raw, source, fetchedAt, rawPath = null }) {
    if (!(raw instanceof Uint8Array)) throw new TypeError('raw must be the response bytes.');
    if (typeof source !== 'string' || !source) throw new TypeError('source is required.');
    if (Number.isNaN(Date.parse(fetchedAt))) throw new TypeError('fetchedAt must be an ISO time.');
    const seasons = new Set(parsed.rows.map(row => `${row.seasonStartYear}|${row.seasonType}`));
    if (seasons.size > 1) throw new Error('One import must hold one season and season type.');
    const [seasonStartYear, seasonType] = seasons.size
      ? [...seasons][0].split('|').map((value, i) => (i ? value : Number(value)))
      : [Number(parsed.parameters.season?.slice(0, 4)) || 0, parsed.parameters.seasonType ?? 'Unknown'];

    const db = this.db;
    const counts = { inserted: 0, unchanged: 0, corrected: 0 };
    db.exec('BEGIN IMMEDIATE');
    try {
      const run = db.prepare(`INSERT INTO import_run(source, season_start_year, season_type, fetched_at,
          imported_at, raw_sha256, raw_bytes, raw_path, rows_received, rows_rejected,
          rows_inserted, rows_unchanged, rows_corrected)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0)`).run(
        source, seasonStartYear, seasonType, new Date(fetchedAt).toISOString(), new Date().toISOString(),
        sha256(raw), raw.byteLength, rawPath, parsed.rows.length + parsed.rejected.length, parsed.rejected.length);
      const runId = Number(run.lastInsertRowid);

      const upsertTeam = db.prepare(`INSERT INTO team(team_id, abbreviation) VALUES (?, ?)
        ON CONFLICT(team_id) DO UPDATE SET abbreviation = excluded.abbreviation`);
      const upsertPlayer = db.prepare(`INSERT INTO player(player_id, name) VALUES (?, ?)
        ON CONFLICT(player_id) DO UPDATE SET name = COALESCE(excluded.name, player.name)`);
      const findGame = db.prepare('SELECT * FROM game WHERE game_id = ?');
      const insertGame = db.prepare(`INSERT INTO game(game_id, season_start_year, season_type, game_date,
        home_team_id, away_team_id) VALUES (?, ?, ?, ?, ?, ?)`);
      const findRow = db.prepare('SELECT * FROM player_game WHERE game_id = ? AND player_id = ?');
      const columns = ['game_id', 'player_id', 'team_id', 'opponent_team_id', 'venue', ...STAT_COLUMNS, 'import_run_id'];
      const insertRow = db.prepare(`INSERT INTO player_game(${columns.join(', ')})
        VALUES (${columns.map(() => '?').join(', ')})`);
      const updateRow = db.prepare(`UPDATE player_game SET ${columns.slice(2).map(name => `${name} = ?`).join(', ')}
        WHERE game_id = ? AND player_id = ?`);
      const keepRevision = db.prepare(`INSERT INTO player_game_revision(game_id, player_id,
        replaced_by_run_id, previous_run_id, previous_values) VALUES (?, ?, ?, ?, ?)`);

      for (const row of parsed.rows) {
        upsertTeam.run(row.teamId, row.teamAbbreviation);
        upsertTeam.run(row.opponentTeamId, row.opponentAbbreviation);
        upsertPlayer.run(row.playerId, row.playerName);
        const neutral = row.venue === 'neutral';
        const home = neutral ? null : row.venue === 'home' ? row.teamId : row.opponentTeamId;
        const away = neutral ? null : row.venue === 'home' ? row.opponentTeamId : row.teamId;
        const game = findGame.get(row.gameId);
        if (!game) {
          insertGame.run(row.gameId, row.seasonStartYear, row.seasonType, row.gameDate, home, away);
        } else if (game.game_date !== row.gameDate || game.home_team_id !== home || game.away_team_id !== away) {
          throw new Error(`Game ${row.gameId} conflicts with stored date or teams.`);
        }
        const values = [row.teamId, row.opponentTeamId, row.venue,
          ...STAT_COLUMNS.map(name => row[Object.keys(ROW_TO_COLUMN).find(key => ROW_TO_COLUMN[key] === name) ?? name] ?? null)];
        const existing = findRow.get(row.gameId, row.playerId);
        if (!existing) {
          insertRow.run(row.gameId, row.playerId, ...values, runId);
          counts.inserted++;
          continue;
        }
        const stored = columns.slice(2, -1).map(name => existing[name]);
        if (stored.every((value, i) => value === values[i])) {
          counts.unchanged++;
          continue;
        }
        const previous = Object.fromEntries(columns.slice(2, -1).map(name => [name, existing[name]]));
        keepRevision.run(row.gameId, row.playerId, runId, existing.import_run_id, JSON.stringify(previous));
        updateRow.run(...values, runId, row.gameId, row.playerId);
        counts.corrected++;
      }
      db.prepare(`UPDATE import_run SET rows_inserted = ?, rows_unchanged = ?, rows_corrected = ?
        WHERE id = ?`).run(counts.inserted, counts.unchanged, counts.corrected, runId);
      db.exec('COMMIT');
      return { runId, ...counts, rejected: parsed.rejected.length };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  // A short data-quality summary per season and season type.
  summary() {
    return this.db.prepare(`SELECT g.season_start_year || '-' || substr(g.season_start_year + 1, 3, 2) AS season, g.season_type AS seasonType,
        COUNT(DISTINCT g.game_id) AS games, COUNT(DISTINCT pg.player_id) AS players,
        COUNT(*) AS playerGames, SUM(pg.minutes IS NULL) AS missingMinutes,
        SUM(pg.minutes = 0) AS zeroMinutes, MIN(g.game_date) AS firstDate, MAX(g.game_date) AS lastDate
      FROM player_game pg JOIN game g USING(game_id)
      GROUP BY g.season_start_year, g.season_type ORDER BY 1, 2`).all().map(row => ({ ...row }));
  }

  // Games where the stored team count is not exactly two: a sign of a partial import.
  incompleteGames() {
    return this.db.prepare(`SELECT game_id AS gameId, COUNT(DISTINCT team_id) AS teams
      FROM player_game GROUP BY game_id HAVING teams <> 2`).all().map(row => ({ ...row }));
  }

  // Box scores for one player, oldest first.
  playerGames(playerId) {
    return this.db.prepare(`SELECT pg.*, g.game_date, g.season_start_year, g.season_type
      FROM player_game pg JOIN game g USING(game_id)
      WHERE pg.player_id = ? ORDER BY g.game_date, pg.game_id`).all(playerId).map(row => ({ ...row }));
  }
}
