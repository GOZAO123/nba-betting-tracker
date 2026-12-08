import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { buildGameContext, opponentFactor, GROUPS, MIN_GAMES } from '../history/game-context.mjs';
import { featureStudy, formatFeatureStudy, STEPS, CHOSEN } from '../history/feature-study.mjs';
import { line, payload, bytes, season } from './fixtures/synthetic-league-game-log.mjs';

const tempDir = () => mkdtempSync(join(tmpdir(), 'nba-gamectx-'));

function store(dir, lines) {
  const s = openBoxScoreStore(join(dir, 'h.sqlite'));
  const data = payload(lines);
  s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
  return s;
}

// SYNTHETIC: one AAA player and one BBB player per game.
// BBB's player scores `bbbPoints(n)`, so AAA "allows"... nothing changes; AAA allows BBB's points.
function games(dates, bbbPoints = () => 15) {
  return dates.flatMap((date, i) => {
    const game = '0099' + String(i + 1).padStart(6, '0');
    return [
      line({ game, date, team: 'AAA', opponent: 'BBB', home: true, player: 1990100001, pts: 20 }),
      line({ game, date, team: 'BBB', opponent: 'AAA', home: false, player: 1990200001, pts: bbbPoints(i + 1) })
    ];
  });
}

test('rest days, back-to-backs and venue come from earlier games only', () => {
  const dir = tempDir();
  try {
    const s = store(dir, games(['2099-11-01', '2099-11-02', '2099-11-05']));
    const ctx = buildGameContext(s);
    s.close();
    const aaa = n => ctx.get(`0099${String(n).padStart(6, '0')}:1990000001`);
    assert.equal(aaa(1).restDays, null);
    assert.equal(aaa(2).restDays, 1);
    assert.equal(aaa(2).opponentRestDays, 1);
    assert.equal(aaa(3).restDays, 3);
    assert.equal(aaa(2).venue, 'home');
    assert.deepEqual(GROUPS.rest.terms(aaa(2), 'PTS', 20), [20, 20, 0]);
    assert.deepEqual(GROUPS.rest.terms(aaa(3), 'PTS', 20), [0, 0, 20]);
    assert.deepEqual(GROUPS.venue.terms(aaa(2), 'PTS', 20), [20, 0]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('opponent and pace ratios are 1 until enough earlier games, then use only earlier games', () => {
  const dir = tempDir();
  try {
    const dates = Array.from({ length: MIN_GAMES + 3 }, (_, i) => new Date(Date.UTC(2099, 10, 1 + 2 * i)).toISOString().slice(0, 10));
    // BBB scores 15 in every game except the last, where it scores 99 (must not leak into that game's context).
    const s = store(dir, games(dates, n => (n === dates.length ? 99 : 15)));
    const ctx = buildGameContext(s);
    s.close();
    const aaa = n => ctx.get(`0099${String(n).padStart(6, '0')}:1990000001`);
    const bbb = n => ctx.get(`0099${String(n).padStart(6, '0')}:1990000002`);
    assert.equal(aaa(MIN_GAMES).opponentAllowed.pts, 1);     // only MIN_GAMES - 1 earlier games
    assert.equal(aaa(MIN_GAMES).pace, 1);
    // From game MIN_GAMES + 1: BBB has allowed AAA's 20 per game; league average per team-game
    // is (20 + 15) / 2 = 17.5, so the ratio is 20 / 17.5.
    assert.ok(Math.abs(aaa(MIN_GAMES + 1).opponentAllowed.pts - 20 / 17.5) < 1e-12);
    assert.ok(Math.abs(bbb(MIN_GAMES + 1).opponentAllowed.pts - 15 / 17.5) < 1e-12);
    // The last game's 99 points are not visible in its own context.
    assert.ok(Math.abs(bbb(dates.length).opponentAllowed.pts - 15 / 17.5) < 1e-12);
    assert.ok(Math.abs(opponentFactor(aaa(MIN_GAMES + 1), 'PTS') - 20 / 17.5) < 1e-12);
    // Both teams have the same possessions in every game, so pace stays at the league average.
    assert.ok(Math.abs(aaa(MIN_GAMES + 1).pace - 1) < 1e-12);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the feature study runs every step and the chosen model on fit and test seasons only', () => {
  const dir = tempDir();
  try {
    const s = openBoxScoreStore(join(dir, 'h.sqlite'));
    for (const [start, seasonId] of [['2096-10-20', '22096'], ['2097-10-20', '22097'], ['2098-10-20', '22098'], ['2099-10-20', '22099']]) {
      const lines = season({ games: 30, start }).map(row => ({ ...row, SEASON_ID: seasonId,
        GAME_ID: '00' + seasonId.slice(3) + row.GAME_ID.slice(4) }));
      const data = payload(lines);
      s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    }
    const study = featureStudy(s, { fitSeason: 2098, testSeason: 2099 });
    s.close();
    assert.equal(study.holdoutSeason, 2100);
    assert.deepEqual(study.steps, STEPS);
    const pts = study.markets.PTS;
    assert.ok(pts.fitCount > 0 && pts.testCount > 0);
    assert.equal(pts.steps.length, STEPS.length);
    assert.deepEqual(pts.chosen.groups, ['absences', ...CHOSEN]);
    assert.ok(Number.isFinite(pts.chosen.testMae));
    assert.match(formatFeatureStudy(study), /Chosen model: M3 \+ absences \+ opponent/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
