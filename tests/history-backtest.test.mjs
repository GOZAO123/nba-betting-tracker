import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { evidenceRow, timesFor, runBacktest, pairedWithUncertainty, formatReport, run, MARKETS }
  from '../history/backtest.mjs';
import { season, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

const tempDir = () => mkdtempSync(join(tmpdir(), 'nba-backtest-'));

function storeWith(dir, seasons) {
  const store = openBoxScoreStore(join(dir, 'h.sqlite'));
  for (const [start, seasonId] of seasons) {
    const lines = season({ games: 30, start }).map(line => ({ ...line, SEASON_ID: seasonId,
      GAME_ID: '00' + seasonId.slice(3) + line.GAME_ID.slice(4) }));
    const data = payload(lines);
    store.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
  }
  return store;
}

test('timing rule: previous night counts, same day does not', () => {
  const today = timesFor('2099-11-02');
  const yesterday = timesFor('2099-11-01');
  assert.ok(yesterday.startAt < today.cutoff && yesterday.finalAt < today.cutoff);
  assert.ok(today.startAt > today.cutoff);
});

test('stored rows become evaluator evidence with neutral sites and DNPs handled', () => {
  const base = { game_id: '0029900001', player_id: 7, team_id: 1, opponent_team_id: 2, season_start_year: 2098,
    game_date: '2099-01-05', minutes: 31, pts: 20, reb: 5, ast: 4, fg3m: 2 };
  const home = evidenceRow({ ...base, venue: 'home' });
  assert.equal(home.event.homeTeamId, 'nba-team-1');
  assert.equal(home.event.season, 2099);
  assert.deepEqual(home.result.stats, { PTS: 20, REB: 5, AST: 4, '3PT': 2, MIN: 31 });
  assert.equal(home.observation.kind, 'retrospective_download');
  assert.equal(home.observation.availableAt, undefined);
  const neutral = evidenceRow({ ...base, venue: 'neutral' });
  assert.equal(neutral.event.neutral, true);
  assert.equal(neutral.event.homeTeamId, undefined);
  const dnp = evidenceRow({ ...base, venue: 'away', minutes: 0, pts: 0, reb: 0, ast: 0, fg3m: 0 });
  assert.equal(dnp.result.participation, 'dnp');
  assert.equal(dnp.result.stats, null);
});

test('forecasts use only earlier games and the next season can use the previous one', () => {
  const dir = tempDir();
  try {
    const store = storeWith(dir, [['2097-10-20', '22097'], ['2098-10-20', '22098'], ['2099-10-20', '22099']]);
    const report = runBacktest(store, { targetSeasons: [2099], keepRows: true });
    store.close();
    assert.equal(report.holdoutSeason, 2100);
    assert.deepEqual(report.historySeasons, [2098, 2099]);
    assert.equal(report.targets, 60);
    assert.equal(report.pointInTimeVerified, false);
    // Player AAA scores 10 + game number in every season (11 ... 40).
    const aaa = report.rows.filter(row => row.target.athleteId === 'nba-player-1990100001');
    assert.equal(aaa.length, 30);
    const pts = n => aaa[n - 1].forecasts.PTS;
    // Game 1 of 2098-99: last 5 = games 26-30 of 2097-98 (36..40), last 20 = games 11-30 (21..40).
    assert.equal(pts(1).M1.value, 38);
    assert.equal(pts(1).M0.value, 30.5);
    // Game 6: last 5 = games 1-5 of this season (11..15); the target game itself (16) is never used.
    assert.equal(pts(6).M1.value, 13);
    assert.equal(aaa[5].actuals.PTS.value, 16);
    // The 2096-97 season isn't stored, so nothing older than 2097-98 can leak in.
    assert.equal(report.metrics.PTS.models.M0.pairedCount, 60);
    for (const market of MARKETS) assert.ok(report.metrics[market].challengerComparisons.M0.playerClustered);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the newest season is refused as a target unless --final-test is given', () => {
  const dir = tempDir();
  try {
    storeWith(dir, [['2098-10-20', '22098'], ['2099-10-20', '22099']]).close();
    const db = join(dir, 'h.sqlite');
    assert.throws(() => run(['--db', db, '--target-season', '2099-00', '--out', join(dir, 'out')], { log: () => {} }), /holdout/);
    const report = run(['--db', db, '--target-season', '2098-99', '--out', join(dir, 'out')], { log: () => {} });
    assert.equal(report.finalTest, false);
    assert.equal(readdirSync(join(dir, 'out')).length, 2);
    const final = run(['--db', db, '--target-season', '2099-00', '--final-test', '--out', join(dir, 'out')], { log: () => {} });
    assert.equal(final.finalTest, true);
    assert.ok(readdirSync(join(dir, 'out')).some(name => name.startsWith('backtest-FINAL-')));
    assert.match(formatReport(final), /PRA/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('player-clustered paired difference matches a hand calculation', () => {
  const row = (athleteId, actual, m3, m0) => ({
    target: { athleteId },
    actuals: { PTS: { status: 'eligible', value: actual } },
    forecasts: { PTS: { M3: { value: m3 }, M0: { value: m0 } } }
  });
  // Deltas |m3-a| - |m0-a|: player A: -1, -3 ; player B: +2, 0.
  const rows = [row('A', 10, 11, 12), row('A', 10, 10, 13), row('B', 10, 13, 11), row('B', 10, 12, 8)];
  const result = pairedWithUncertainty(rows, 'PTS', 'M0');
  assert.equal(result.pairedCount, 4);
  assert.equal(result.maeDelta, -0.5);
  // Cluster sums minus count*mean: A: -4+1 = -3, B: 2+1 = 3. SE = sqrt(2/1 * 18) / 4 = 1.5.
  assert.equal(result.standardError, 1.5);
  assert.deepEqual(result.ci95, [-0.5 - 1.96 * 1.5, -0.5 + 1.96 * 1.5]);
  const skipped = pairedWithUncertainty([row('A', 10, null, 12)], 'PTS', 'M0');
  assert.equal(skipped.pairedCount, 0);
});
