import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { buildTeamContext, featureVector, marketStat } from '../history/team-context.mjs';
import { leastSquares, absenceStudy, formatStudy } from '../history/absence-study.mjs';
import { line, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

const tempDir = () => mkdtempSync(join(tmpdir(), 'nba-absence-'));
const STAR = 1990100001;
const WING = 1990100002;
const BENCH = 1990100003;

// SYNTHETIC: team AAA has a star (36 min, 30 pts), a wing (30 min) and a bench player.
// The star misses every game where `starOut(n)` is true; then the wing scores 10 more.
function seasonLines(seasonId, start, games, starOut) {
  const lines = [];
  for (let n = 1; n <= games; n++) {
    const date = new Date(Date.parse(start + 'T00:00:00Z') + 2 * n * 86400000).toISOString().slice(0, 10);
    const game = '00' + seasonId.slice(3) + String(n).padStart(6, '0');
    const common = { game, date, team: 'AAA', opponent: 'BBB', home: n % 2 === 1, SEASON_ID: seasonId, GAME_ID: game };
    const out = starOut(n);
    if (!out) lines.push(line({ ...common, player: STAR, min: 36, pts: 30, ast: 6 }));
    lines.push(line({ ...common, player: WING, min: out ? 36 : 30, pts: out ? 25 : 15, ast: 3 }));
    lines.push(line({ ...common, player: BENCH, min: 12, pts: 4, ast: 1 }));
    lines.push(line({ game, date, team: 'BBB', opponent: 'AAA', home: n % 2 === 0, player: 1990200001,
      SEASON_ID: seasonId, GAME_ID: game }));
  }
  return lines;
}

function storeWith(dir, seasons) {
  const store = openBoxScoreStore(join(dir, 'h.sqlite'));
  for (const lines of seasons) {
    const data = payload(lines);
    store.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
  }
  return store;
}

test('an absent rotation player is counted for teammates, using only earlier games', () => {
  const dir = tempDir();
  try {
    const store = storeWith(dir, [seasonLines('22099', '2099-10-20', 15, n => n === 12)]);
    const context = buildTeamContext(store);
    store.close();
    const game = n => '0099' + String(n).padStart(6, '0');
    const wing12 = context.get(`${game(12)}:${WING}`);
    assert.equal(wing12.windowGames, 10);
    assert.equal(wing12.rotationSize, 2);           // star and wing; bench is under 15 minutes
    assert.equal(wing12.absentCount, 1);
    assert.equal(wing12.missing.pts, 30);
    assert.equal(wing12.missing.minutes, 36);
    assert.equal(wing12.ownRecentMinutes, 30);       // game 12's own 36 minutes are not used
    assert.equal(marketStat(wing12.missing, 'PA'), 36);
    // The bench player also sees the star missing; the star has no row in game 12.
    assert.equal(context.get(`${game(12)}:${BENCH}`).missing.pts, 30);
    assert.equal(context.get(`${game(12)}:${STAR}`), undefined);
    // Game 13: the star is back but was in the rotation all along, so nothing is missing.
    assert.equal(context.get(`${game(13)}:${WING}`).absentCount, 0);
    // The first game has no earlier games, so no rotation.
    assert.equal(context.get(`${game(1)}:${WING}`).rotationSize, 0);
    assert.deepEqual(featureVector(wing12, 'PTS', 15), [1, 30, 36, 30 * (30 / 36), 0, 15]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a returning big-minutes player is flagged after a long absence', () => {
  const dir = tempDir();
  try {
    // The star plays games 1-10, misses 11-25, returns in 26.
    const store = storeWith(dir, [seasonLines('22099', '2099-10-20', 26, n => n > 10 && n < 26)]);
    const context = buildTeamContext(store);
    store.close();
    const wing26 = context.get(`0099000026:${WING}`);
    assert.equal(wing26.absentCount, 0);
    assert.equal(wing26.returningCount, 1);
    assert.equal(wing26.returning.pts, 30);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('least squares recovers known coefficients', () => {
  const X = [];
  const y = [];
  for (let i = 0; i < 50; i++) {
    const a = i % 7;
    const b = (i * 3) % 11;
    X.push([1, a, b]);
    y.push(2 + 0.5 * a - 1.5 * b);
  }
  const [c0, c1, c2] = leastSquares(X, y, 0);
  assert.ok(Math.abs(c0 - 2) < 1e-9 && Math.abs(c1 - 0.5) < 1e-9 && Math.abs(c2 + 1.5) < 1e-9);
});

test('the study learns the absence effect on the fit season and cuts the error on the test season', () => {
  const dir = tempDir();
  try {
    const out = n => n % 4 === 0;  // the star misses every 4th game; the wing then scores 25 instead of 15
    const store = storeWith(dir, [
      seasonLines('22096', '2096-10-20', 40, out),            // 2096-97: history only
      seasonLines('22097', '2097-10-20', 60, out),            // 2097-98: fit
      seasonLines('22098', '2098-10-20', 60, out),            // 2098-99: test
      seasonLines('22099', '2099-10-20', 10, () => false)     // 2099-00: holdout, not used
    ]);
    const study = absenceStudy(store, { fitSeason: 2098, testSeason: 2099 });
    store.close();
    assert.equal(study.holdoutSeason, 2100);
    assert.equal(study.pointInTimeVerified, false);
    const pts = study.markets.PTS;
    assert.ok(pts.testCount > 0 && pts.fitCount > 0);
    assert.ok(pts.coefficients.missingStat > 0 || pts.coefficients['missingStat x ownShare'] > 0);
    assert.ok(pts.testMae['M3+absences'] < pts.testMae.M3 * 0.8,
      `expected a large cut: ${JSON.stringify(pts.testMae)}`);
    assert.ok(pts.absencesVsM3.maeDelta < 0);
    assert.match(formatStudy(study), /Teammate-absence study: fit on 2097-98, tested on 2098-99/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
