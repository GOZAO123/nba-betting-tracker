// SYNTHETIC only: a tiny in-memory store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { qualityReport, formatQuality } from '../history/data-quality.mjs';

function store() {
  const s = openBoxScoreStore(':memory:');
  const db = s.db;
  db.prepare(`INSERT INTO import_run(id, source, season_start_year, season_type, fetched_at, imported_at, raw_sha256, raw_bytes, rows_received, rows_rejected, rows_inserted, rows_unchanged, rows_corrected)
    VALUES (1, 'synthetic', 2025, 'Regular Season', 'x', 'x', 'x', 0, 20, 0, 20, 0, 0)`).run();
  db.prepare("INSERT INTO team VALUES (1, 'AAA'), (2, 'BBB')").run();
  const game = (id, date) => {
    db.prepare("INSERT INTO game VALUES (?, 2025, 'Regular Season', ?, 1, 2)").run(id, date);
    for (const [team, opp, venue, base] of [[1, 2, 'home', 100], [2, 1, 'away', 200]]) {
      for (let i = 0; i < 5; i++) {
        db.prepare('INSERT OR IGNORE INTO player VALUES (?, ?)').run(base + i, `Player ${base + i}`);
        db.prepare(`INSERT INTO player_game(game_id, player_id, team_id, opponent_team_id, venue, minutes, fgm, fga, fg3m, fg3a, ftm, fta, oreb, dreb, reb, ast, stl, blk, tov, pf, pts, plus_minus, import_run_id)
          VALUES (?, ?, ?, ?, ?, 48, 5, 10, 1, 3, 2, 2, 1, 4, 5, 3, 1, 0, 2, 2, 13, 0, 1)`).run(id, base + i, team, opp, venue);
      }
    }
  };
  return { s, db, game };
}

test('a clean store has no hard problems', () => {
  const { s, game } = store();
  game('G1', '2025-11-01'); game('G2', '2025-11-03');
  const r = qualityReport(s.db);
  assert.equal(r.problems, 0, formatQuality(r));
  assert.equal(r.seasons[0].games, 2);
  assert.match(formatQuality(r), /No hard problems found/);
  s.close();
});

test('flags the same game stored twice, impossible box scores and a player on two teams', () => {
  const { s, db, game } = store();
  game('G1', '2025-11-01'); game('ESPN-G1', '2025-11-01');                 // same date and teams, another source's ID
  db.prepare("UPDATE player_game SET pts = 99 WHERE game_id = 'G1' AND player_id = 100").run();   // points don't add up
  db.prepare("UPDATE player_game SET fg3m = 7 WHERE game_id = 'G1' AND player_id = 101").run();   // more threes than shots
  const r = qualityReport(db);
  assert.equal(r.duplicateGames.length, 1);
  assert.equal(r.teamTwiceSameDay.length, 2);
  assert.equal(r.playerTwiceSameDay.length, 10);
  assert.equal(r.impossible.find(i => i.name === 'PTS ≠ 2·FGM + 3PM + FTM').count, 2);
  assert.ok(r.impossible.find(i => i.name === 'made > attempted').count >= 1);
  assert.ok(r.problems > 0);
  assert.match(formatQuality(r), /⚠️ No game stored twice/);
  s.close();
});
