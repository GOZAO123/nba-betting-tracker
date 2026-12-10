import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEspnSummary, storeIdentity, ESPN_ID_BASE } from '../history/espn-boxscore.mjs';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { season, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

// SYNTHETIC ESPN summary in ESPN's shape; teams AAA/BBB match the synthetic NBA.com fixture.
const KEYS = ['minutes', 'points', 'fieldGoalsMade-fieldGoalsAttempted', 'threePointFieldGoalsMade-threePointFieldGoalsAttempted',
  'freeThrowsMade-freeThrowsAttempted', 'rebounds', 'assists', 'turnovers', 'steals', 'blocks', 'offensiveRebounds',
  'defensiveRebounds', 'fouls', 'plusMinus'];
const athlete = (id, name, stats, extra = {}) => ({ athlete: { id: String(id), displayName: name }, didNotPlay: false, stats, ...extra });
function summary({ eventId = '401999001', date = '2099-12-20T00:30Z', final = true, neutral = false } = {}) {
  return {
    header: { id: eventId, season: { year: 2100, type: 2 }, competitions: [{ date, neutralSite: neutral,
      status: { type: { name: final ? 'STATUS_FINAL' : 'STATUS_SCHEDULED', completed: final } },
      competitors: [{ homeAway: 'home', team: { id: '1', abbreviation: 'AAA' } }, { homeAway: 'away', team: { id: '2', abbreviation: 'BBB' } }] }] },
    boxscore: { players: [
      { team: { id: '1', abbreviation: 'AAA' }, statistics: [{ keys: KEYS, athletes: [
        athlete(11, 'Test Player 1990100001', ['34', '27', '10-18', '3-7', '4-4', '6', '5', '2', '1', '0', '1', '5', '3', '+8']),
        athlete(12, 'Brand New Rookie', ['12', '4', '2-5', '0-1', '0-0', '2', '1', '0', '0', '1', '0', '2', '1', '-3']),
        athlete(13, 'Bench Guy', [], { didNotPlay: true, reason: "COACH'S DECISION" }),
        athlete(14, 'Seconds Only', ['0', '0', '0-0', '0-0', '0-0', '1', '0', '0', '0', '0', '0', '1', '0', '0'])] }] },
      { team: { id: '2', abbreviation: 'BBB' }, statistics: [{ keys: KEYS, athletes: [
        athlete(21, 'Test Player 1990200001', ['36', '15', '6-14', '1-4', '2-2', '9', '3', '1', '2', '1', '4', '5', '2', '-8']),
        athlete(22, 'Broken Line', ['20', '5', '2-5', '0-1', '1-2', '7', '1', '0', '0', '0', '1', '2', '1', '0'])] }] }
    ] }
  };
}

function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'espn-'));
  try {
    const s = openBoxScoreStore(join(dir, 'h.sqlite'));
    const data = payload(season({ games: 6, start: '2099-10-20' }));
    s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    try { fn(s); } finally { s.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('an ESPN box score becomes store rows with NBA.com identities, and imports', () => withStore(s => {
  const result = parseEspnSummary(summary(), storeIdentity(s));
  assert.equal(result.gameDate, '2099-12-19');                     // US date of a 00:30 UTC tip-off
  const { rows, rejected } = result.parsed;
  assert.equal(rows.length, 4);                                    // the DNP and the broken line are left out
  const cameo = rows.find(r => r.playerName === 'Seconds Only');   // on court for seconds: kept (Betano.pt: the bet stands)
  assert.deepEqual([cameo.minutes, cameo.reb], [0, 1]);
  assert.deepEqual(rejected.map(r => [r.name, r.reasons]), [['Broken Line', ['REB!=OREB+DREB']]]);
  const star = rows.find(r => r.playerId === 1990100001);
  assert.deepEqual([star.gameId, star.teamId, star.opponentTeamId, star.venue, star.minutes, star.pts, star.fgm, star.fga,
    star.fg3m, star.reb, star.ast, star.plusMinus], ['E401999001', 1990000001, 1990000002, 'home', 34, 27, 10, 18, 3, 6, 5, 8]);
  assert.equal(rows.find(r => r.playerName === 'Brand New Rookie').playerId, ESPN_ID_BASE + 12);
  assert.deepEqual(result.newPlayers, ['Brand New Rookie', 'Seconds Only']);
  assert.equal(rows.find(r => r.playerId === 1990200001).venue, 'away');

  const raw = new TextEncoder().encode(JSON.stringify(summary()));
  s.importGameLog({ parsed: result.parsed, raw, source: 'espn summary', fetchedAt: '2100-01-01T00:00:00Z' });
  assert.equal(s.db.prepare("SELECT COUNT(*) n FROM player_game WHERE game_id = 'E401999001'").get().n, 4);
  // Importing the same game again is skipped: same date and teams already stored.
  assert.equal(parseEspnSummary(summary(), storeIdentity(s)).skipped, 'already in the store');
}));

test('unfinished games, games already stored from NBA.com and neutral sites', () => withStore(s => {
  assert.equal(parseEspnSummary(summary({ final: false }), storeIdentity(s)).skipped, 'not final');
  // The synthetic NBA.com season has AAA v BBB on 2099-10-20.
  assert.equal(parseEspnSummary(summary({ date: '2099-10-21T00:30Z' }), storeIdentity(s)).skipped, 'already in the store');
  const neutral = parseEspnSummary(summary({ neutral: true, eventId: '401999002' }), storeIdentity(s));
  assert.ok(neutral.parsed.rows.every(r => r.venue === 'neutral'));
  assert.throws(() => parseEspnSummary({ header: {} }, storeIdentity(s)), /no event id/);
}));

test('a day from ESPN: compare mode writes nothing, import mode loads the game once', async () => {
  const { updateFromEspn, datesBetween } = await import('../history/update-from-espn.mjs');
  assert.deepEqual(datesBetween('2099-12-30', '2100-01-01'), ['2099-12-30', '2099-12-31', '2100-01-01']);
  const dir = mkdtempSync(join(tmpdir(), 'espn-day-'));
  try {
    const s = openBoxScoreStore(join(dir, 'h.sqlite'));
    const data = payload(season({ games: 6, start: '2099-10-20' }));
    s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    const urls = [];
    const fetchImpl = async url => {
      urls.push(url);
      const body = url.includes('/scoreboard')
        ? { events: [{ id: '401999001', status: { type: { completed: true } } }, { id: '401999009', status: { type: { completed: false } } }] }
        : summary();
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    };
    const before = s.db.prepare('SELECT COUNT(*) n FROM player_game').get().n;
    const compared = await updateFromEspn({ store: s, dates: ['2099-12-19'], compare: true, fetchImpl, log: () => {} });
    assert.equal(compared.comparisons.length, 1);
    assert.equal(s.db.prepare('SELECT COUNT(*) n FROM player_game').get().n, before);       // nothing written
    const first = await updateFromEspn({ store: s, dates: ['2099-12-19'], fetchImpl, log: () => {} });
    assert.equal(first.imported, 1);
    const again = await updateFromEspn({ store: s, dates: ['2099-12-19'], fetchImpl, log: () => {} });
    assert.deepEqual([again.imported, again.skipped], [0, 1]);
    assert.ok(urls.every(u => u.startsWith('https://site.api.espn.com/')));
    assert.ok(!urls.some(u => u.includes('401999009')));                                // unfinished game not requested
    s.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
