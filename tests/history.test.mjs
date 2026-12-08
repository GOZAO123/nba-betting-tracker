import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLeagueGameLog, parseGameDate, parseMatchup, seasonEndingYear, GameLogFormatError }
  from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore, sha256 } from '../history/box-score-store.mjs';
import { playerHistory, forecastCutoff, toAppearance } from '../history/feature-export.mjs';
import { run, gameLogUrl } from '../history/update-history.mjs';
import { buildPlayerStatisticalFeatures } from '../player-statistical-features.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { HEADERS, TEAMS, line, season, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

const tempDir = () => mkdtempSync(join(tmpdir(), 'nba-history-'));
const AAA_PLAYER = 1990100001;

test('parses dates, matchups and season labels', () => {
  assert.equal(parseGameDate('2099-10-20'), '2099-10-20');
  assert.equal(parseGameDate('2099-10-20T00:00:00'), '2099-10-20');
  assert.equal(parseGameDate('OCT 20, 2099'), '2099-10-20');
  assert.equal(parseGameDate('2099-02-30'), null);
  assert.deepEqual(parseMatchup('AAA vs. BBB', 'AAA'), { venue: 'home', opponentAbbreviation: 'BBB' });
  assert.deepEqual(parseMatchup('AAA @ BBB', 'AAA'), { venue: 'away', opponentAbbreviation: 'BBB' });
  assert.equal(parseMatchup('BBB @ AAA', 'AAA'), null);
  assert.equal(seasonEndingYear('2024-25'), 2025);
  assert.equal(seasonEndingYear('1999-00'), 2000);
  assert.equal(seasonEndingYear('2024-26'), null);
});

test('reads columns by name, resolves opponents and rejects bad rows', () => {
  const lines = season({ games: 2 });
  lines.push(line({ game: '0029999990', date: '2099-12-01', team: 'AAA', opponent: 'BBB', home: true,
    player: 1990100002, oreb: 1, dreb: 1, REB: 5 }));
  lines.push(line({ game: '0029999991', date: '2099-12-02', team: 'AAA', opponent: 'BBB', home: true,
    player: 1990100003, MATCHUP: 'AAA vs BBB' }));
  const shuffled = [...HEADERS].reverse();
  const parsed = parseLeagueGameLog(payload(lines, { headers: shuffled }));
  assert.equal(parsed.rows.length, 4);
  const first = parsed.rows.find(row => row.playerId === AAA_PLAYER && row.gameId === '0029900001');
  assert.equal(first.venue, 'home');
  assert.equal(first.opponentTeamId, TEAMS.BBB.id);
  assert.equal(first.seasonStartYear, 2099);
  assert.equal(first.seasonType, 'Regular Season');
  assert.equal(first.reb, 5);
  assert.equal(first.pts, 11);
  const reasons = parsed.rejected.flatMap(item => item.reasons);
  assert.ok(reasons.includes('REB!=OREB+DREB'));
  assert.ok(reasons.includes('MATCHUP'));
});

test('a game with only one team present cannot resolve the opponent', () => {
  const parsed = parseLeagueGameLog(payload([
    line({ game: '0029900001', date: '2099-10-20', team: 'AAA', opponent: 'BBB', home: true, player: 1 })
  ]));
  assert.equal(parsed.rows.length, 0);
  assert.deepEqual(parsed.rejected[0].reasons, ['OPPONENT_UNRESOLVED']);
});

test('fails loudly when a required column is missing or the result set is absent', () => {
  const headers = HEADERS.filter(name => name !== 'FG3M');
  assert.throws(() => parseLeagueGameLog(payload(season({ games: 1 }), { headers })), GameLogFormatError);
  assert.throws(() => parseLeagueGameLog({ resultSets: [] }), GameLogFormatError);
});

test('imports once, re-imports as unchanged and keeps corrections with the previous values', () => {
  const dir = tempDir();
  try {
    const store = openBoxScoreStore(join(dir, 'h.sqlite'));
    const original = payload(season({ games: 3 }));
    const first = store.importGameLog({ parsed: parseLeagueGameLog(original), raw: bytes(original),
      source: 'test', fetchedAt: '2100-01-01T00:00:00.000Z' });
    assert.deepEqual({ inserted: first.inserted, unchanged: first.unchanged, corrected: first.corrected }, { inserted: 6, unchanged: 0, corrected: 0 });

    const again = store.importGameLog({ parsed: parseLeagueGameLog(original), raw: bytes(original),
      source: 'test', fetchedAt: '2100-01-02T00:00:00.000Z' });
    assert.deepEqual([again.inserted, again.unchanged, again.corrected], [0, 6, 0]);

    const lines = season({ games: 3 });
    lines[0].PTS = 99;
    const corrected = payload(lines);
    const third = store.importGameLog({ parsed: parseLeagueGameLog(corrected), raw: bytes(corrected),
      source: 'test', fetchedAt: '2100-01-03T00:00:00.000Z' });
    assert.deepEqual([third.inserted, third.unchanged, third.corrected], [0, 5, 1]);
    assert.equal(store.playerGames(AAA_PLAYER)[0].pts, 99);
    const revision = store.db.prepare('SELECT * FROM player_game_revision').get();
    assert.equal(JSON.parse(revision.previous_values).pts, 11);
    assert.equal(revision.previous_run_id, first.runId);

    const runs = store.db.prepare('SELECT raw_sha256, rows_received FROM import_run ORDER BY id').all();
    assert.equal(runs[0].raw_sha256, sha256(bytes(original)));
    assert.equal(runs[2].raw_sha256, sha256(bytes(corrected)));
    assert.deepEqual(store.summary().map(row => [row.season, row.games, row.players, row.playerGames]), [['2099-00', 3, 2, 6]]);
    assert.deepEqual(store.incompleteGames(), []);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a conflicting game date rolls the whole import back', () => {
  const dir = tempDir();
  try {
    const store = openBoxScoreStore(join(dir, 'h.sqlite'));
    const original = payload(season({ games: 2 }));
    store.importGameLog({ parsed: parseLeagueGameLog(original), raw: bytes(original), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    const lines = season({ games: 3 });
    lines[2].GAME_DATE = lines[3].GAME_DATE = '2099-11-11';
    const bad = payload(lines);
    assert.throws(() => store.importGameLog({ parsed: parseLeagueGameLog(bad), raw: bytes(bad), source: 'test',
      fetchedAt: '2100-01-02T00:00:00Z' }), /conflicts/);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM import_run').get().n, 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM player_game').get().n, 4);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('exported history feeds the existing feature and projection engines with only earlier games', () => {
  const dir = tempDir();
  try {
    const store = openBoxScoreStore(join(dir, 'h.sqlite'));
    // Games 24 and 25 are on consecutive days (a back-to-back).
    const data = payload(season({ games: 25, backToBackAt: [24] }));
    store.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    const history = playerHistory(store, AAA_PLAYER);
    store.close();

    const target = history.games[24];
    assert.equal(target.gameId, '0029900025');
    const profile = buildPlayerStatisticalFeatures({
      appearances: history.appearances, cutoff: target.cutoff, athleteId: history.athleteId, season: target.season
    });
    // The night-before game (24) is included; the target game itself is not.
    assert.deepEqual(profile.windows.last5.eventIds,
      ['nba-game-0029900020', 'nba-game-0029900021', 'nba-game-0029900022', 'nba-game-0029900023', 'nba-game-0029900024']);
    assert.equal(profile.dataQuality.atOrAfterCutoff, 1);
    assert.equal(profile.windows.last5.markets.PTS.mean, 32);
    assert.equal(profile.windows.last5.markets.PRA.mean, 32 + 5 + 5);

    const projection = projectPlayerMarkets(profile);
    assert.equal(projection.minutes.expectedMinutes, 30);
    assert.ok(projection.markets.PTS.eligible);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('zero-minute rows count as did-not-play and cutoffs follow the documented rule', () => {
  const row = { game_id: '0029900001', player_id: 1, team_id: 2, opponent_team_id: 3, venue: 'home',
    season_start_year: 2099, game_date: '2099-10-20', minutes: 0, pts: 0, reb: 0, ast: 0, fg3m: 0 };
  const appearance = toAppearance(row);
  assert.equal(appearance.played, false);
  assert.equal(appearance.stats, null);
  assert.equal(appearance.season, 2100);
  assert.equal(appearance.completedAt - appearance.date, 33 * 3600000);
  assert.equal(forecastCutoff('2099-10-21') - appearance.completedAt, 7 * 3600000);
});

test('the command fetches one season, keeps the raw file and re-imports it without network', async () => {
  const dir = tempDir();
  try {
    const data = payload(season({ games: 4 }));
    const requested = [];
    const fetchImpl = async (url, options) => {
      requested.push({ url, referer: options.headers.Referer });
      return new Response(JSON.stringify(data), { status: 200 });
    };
    const db = join(dir, 'h.sqlite');
    const rawDir = join(dir, 'raw');
    const report = await run(['--season', '2099-00', '--db', db, '--raw-dir', rawDir], { fetchImpl, log: () => {} });
    assert.equal(requested.length, 1);
    assert.equal(requested[0].url, gameLogUrl('2099-00', 'Regular Season'));
    assert.equal(requested[0].referer, 'https://www.nba.com/');
    assert.equal(report.imports[0].inserted, 8);
    const [file] = readdirSync(rawDir);
    assert.equal(sha256(readFileSync(join(rawDir, file))), report.imports[0].sha256);

    const failing = async () => { throw new Error('network must not be used'); };
    const replay = await run(['--from-file', join(rawDir, file), '--db', db], { fetchImpl: failing, log: () => {} });
    assert.equal(replay.imports[0].unchanged, 8);
    assert.equal(replay.summary[0].playerGames, 8);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the command rejects malformed season labels before any request', async () => {
  await assert.rejects(run(['--season', '2024', '--db', ':memory:'], { fetchImpl: async () => assert.fail() }), /2024-25/);
});

test('neutral-site games (both teams listed as away) are stored as neutral with no home team', () => {
  const dir = tempDir();
  try {
    const lines = [
      line({ game: '0029900001', date: '2099-11-01', team: 'AAA', opponent: 'BBB', home: false, player: AAA_PLAYER }),
      line({ game: '0029900001', date: '2099-11-01', team: 'BBB', opponent: 'AAA', home: false, player: 1990200001 }),
      line({ game: '0029900002', date: '2099-11-03', team: 'AAA', opponent: 'BBB', home: true, player: AAA_PLAYER }),
      line({ game: '0029900002', date: '2099-11-03', team: 'BBB', opponent: 'AAA', home: false, player: 1990200001 })
    ];
    const parsed = parseLeagueGameLog(payload(lines));
    assert.deepEqual(parsed.rows.map(row => row.venue), ['neutral', 'neutral', 'home', 'away']);
    const store = openBoxScoreStore(join(dir, 'h.sqlite'));
    const data = payload(lines);
    const result = store.importGameLog({ parsed, raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    assert.equal(result.inserted, 4);
    const games = store.db.prepare('SELECT game_id, home_team_id, away_team_id FROM game ORDER BY game_id').all();
    assert.deepEqual(games.map(game => [game.home_team_id, game.away_team_id]),
      [[null, null], [TEAMS.AAA.id, TEAMS.BBB.id]]);
    const history = playerHistory(store, AAA_PLAYER);
    assert.deepEqual(history.appearances.map(row => row.venue), ['neutral', 'home']);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a version 1 store is upgraded in place and keeps its rows', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = tempDir();
  const path = join(dir, 'h.sqlite');
  try {
    const store = openBoxScoreStore(path);
    const data = payload(season({ games: 2 }));
    store.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    store.close();
    // Recreate the version 1 table (no 'neutral' allowed) with the same rows.
    const db = new DatabaseSync(path);
    const createV2 = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'player_game'").get().sql;
    db.exec(`PRAGMA foreign_keys = OFF; ALTER TABLE player_game RENAME TO old;
      ${createV2.replace("'home','away','neutral'", "'home','away'")};
      INSERT INTO player_game SELECT * FROM old; DROP TABLE old; PRAGMA user_version = 1;`);
    db.close();

    const upgraded = openBoxScoreStore(path);
    assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, 2);
    assert.equal(upgraded.db.prepare('SELECT COUNT(*) AS n FROM player_game').get().n, 4);
    const neutral = payload([
      line({ game: '0029900009', date: '2099-12-01', team: 'AAA', opponent: 'BBB', home: false, player: AAA_PLAYER }),
      line({ game: '0029900009', date: '2099-12-01', team: 'BBB', opponent: 'AAA', home: false, player: 1990200001 })
    ]);
    assert.equal(upgraded.importGameLog({ parsed: parseLeagueGameLog(neutral), raw: bytes(neutral), source: 'test',
      fetchedAt: '2100-01-02T00:00:00Z' }).inserted, 2);
    upgraded.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
