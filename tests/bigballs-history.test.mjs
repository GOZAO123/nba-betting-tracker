import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeBigBalls, bigBallsIdentity } from '../tools/bigballs-history.mjs';
import { prospectiveTraining } from '../tools/prospective-history.mjs';

const origin = 'https://api.bigballsdata.com';
const id = n => '11111111-2222-4333-8444-' + String(n).padStart(12, '0');
const player = id(1);
const home = id(2);
const away = id(3);
const other = id(4);
const capture = '2026-12-01T10:00:00.0001234Z';
const matchPath = '/v1/matches?sport=basketball&league=nba&season=2026&team=' +
  home + '&type=REG&status=finished&limit=200&offset=0';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'bigballs-history-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = Object.fromEntries(['lookupStem', 'logStem', 'matchStem', 'firstBoxStem', 'batchDirectory']
    .map(name => [name, join(root, name)]));
  mkdirSync(files.batchDirectory);
  const day = index => '2026-10-' + String(index + 1).padStart(2, '0');
  const matches = Array.from({ length: 20 }, (_, i) => ({
    id: id(100 + i), match_id: id(100 + i), game_date: day(i), time_precision: 'timestamp',
    kickoff_utc: day(i + 1) + 'T01:00:00.000Z', sport: 'basketball', league: 'NBA',
    season: 2026, season_type: 'Regular Season', status: 'finished',
    home: { id: home }, away: { id: away, short_name: 'SYN', name: 'Synthetic Opponent' }
  }));
  const list = { data: matches, meta: { source_precedence: { key: 'canonical_game_id', rule: 'Synthetic rule' } },
    pagination: { offset: 0, limit: 200, total: matches.length } };
  const log = { data: matches.map(match => ({
    date: match.game_date, abbr: 'SYN', opponent: 'Synthetic Opponent',
    min_played: 31, pts: 20, reb: 2, ast: 3, fg3m: 1, postseason: false
  })).reverse() };
  const boxes = matches.map((match, index) => ({
    data: {
      home: [{ player_id: player, name: 'Jalen Brunson', points: 20, rebounds: 2, assists: 3,
        three_pointers_made: 1, minutes: 31, seconds_played: index === 0 ? null : 1830 }],
      away: [{ player_id: other, points: 7, rebounds: 1, assists: 0, three_pointers_made: 0, minutes: 10 }]
    },
    meta: { box_available: true, players_returned: 2, players_unassigned: 0,
      box_rows_revised: index === 0 ? 1 : 0, box_first_written_at: '2026-10-03T02:00:00Z' }
  }));
  function write(stem, path, body, observed = capture, overrides = {}) {
    const bytes = Buffer.from(JSON.stringify(body));
    writeFileSync(stem + '.body', bytes);
    writeFileSync(stem + '.json', JSON.stringify({
      requestUrl: origin + path, httpStatus: 200, retrievedAtUtc: observed,
      sha256: createHash('sha256').update(bytes).digest('hex'), ...overrides
    }));
  }
  const writeLog = () => write(files.logStem, '/v1/players/' + player + '/gamelog?season=2026', log);
  const writeMatches = () => write(files.matchStem, matchPath, list);
  function writeBox(index, observed) {
    const matchId = id(100 + index);
    write(index === 0 ? files.firstBoxStem : join(files.batchDirectory, matchId),
      '/v1/nba/games/' + matchId + '/box', boxes[index], observed);
  }
  write(files.lookupStem, '/v1/players?sport=basketball&league=nba&name=brunson', {
    data: [{ id: player, team_id: home, name: 'Jalen Brunson', team_name: 'New York Knicks',
      league_name: 'NBA', sport: 'basketball' }], pagination: { offset: 0, total: 1 }
  });
  writeLog();
  writeMatches();
  boxes.forEach((_, index) => writeBox(index));
  return { files, list, log, boxes, write, writeLog, writeMatches, writeBox };
}

test('normalizes namespaced identities, chronological dates, season years, and mixed minute precision', t => {
  const { files } = fixture(t);
  const { dataset, report } = normalizeBigBalls(files);
  const [first, second] = dataset.appearances;
  assert.equal(first.match.nativeId, id(100));
  assert.equal(first.match.namespace, 'bigballs:nba');
  assert.notEqual(bigBallsIdentity('team', player).key, dataset.subject.key);
  assert.notEqual(dataset.subject.key, 'espn:nba:player:' + player);
  assert.equal(first.seasonStartingYear, 2026);
  assert.equal(first.seasonEndingYear, 2027);
  assert.equal(first.chronology.nbaLocalGameDate, '2026-10-01');
  assert.equal(first.chronology.providerKickoffUtc, '2026-10-02T01:00:00.000Z');
  assert.equal(first.chronology.actualTipOffUtc, null);
  assert.equal(first.chronology.verifiedPlayedUtcDay, null);
  assert.deepEqual(first.subjectAppearance.minutes, {
    status: 'played', wholeMinutes: 31, exactSeconds: null, precision: 'whole_minutes'
  });
  assert.equal(second.subjectAppearance.minutes.exactSeconds, 1830);
  assert.equal(dataset.sources.length, 23);
  assert.equal(report.boxesWithReportedRevisions[0].revisedRows, 1);
  assert.equal(report.otherPlayers.descriptiveCandidates, 20);
  assert.equal(report.strictEligibleAppearances, 0);
  // Even deliberate placement in a legacy history input cannot make this shape eligible.
  const training = prospectiveTraining({ athleteId: '123', cutoff: Date.parse('2027-01-01T00:00:00Z'),
    season: 2027, phase: 'regular', eventId: '456' }, dataset.appearances, 'historical');
  assert.equal(training.appearances.length, 0);
});

test('rejects duplicate matches, duplicate log candidates and conflicting subject box statistics', t => {
  const original = fixture(t);
  original.list.data[1] = original.list.data[0];
  original.writeMatches();
  assert.throws(() => normalizeBigBalls(original.files), /Duplicate or conflicting match/);
  const duplicated = fixture(t);
  duplicated.log.data[1] = duplicated.log.data[0];
  duplicated.writeLog();
  assert.throws(() => normalizeBigBalls(duplicated.files), /Duplicate, incomplete or conflicting/);
  const conflicting = fixture(t);
  conflicting.boxes[1].data.home[0].points++;
  conflicting.writeBox(1);
  assert.throws(() => normalizeBigBalls(conflicting.files), /statistics conflict/);
  conflicting.boxes[1].data.home[0].points--;
  conflicting.boxes[1].data.home[0].seconds_played = 1829;
  conflicting.writeBox(1);
  assert.throws(() => normalizeBigBalls(conflicting.files), /statistics conflict/);
});

test('profiles duplicate and incomplete other players without treating them as usable', t => {
  const f = fixture(t);
  f.boxes[0].data.away.push({ ...f.boxes[0].data.away[0] }, { player_id: null, minutes: 0 });
  f.boxes[0].meta.players_returned += 2;
  f.writeBox(0);
  const { report } = normalizeBigBalls(f.files);
  assert.equal(report.otherPlayers.identity.duplicate, 2);
  assert.equal(report.otherPlayers.identity.missing_or_invalid, 1);
  assert.equal(report.otherPlayers.participation.no_positive_play_time, 1);
  assert.equal(report.otherPlayers.descriptiveCandidates, 19);
});

test('checks raw integrity, receipt status and UTC metadata', t => {
  const f = fixture(t);
  appendFileSync(f.files.firstBoxStem + '.body', ' ');
  assert.throws(() => normalizeBigBalls(f.files), /SHA-256 mismatch/);
  f.writeBox(0, '2026-02-31T10:00:00Z');
  assert.throws(() => normalizeBigBalls(f.files), /Invalid UTC timestamp/);
  f.write(f.files.firstBoxStem, '/v1/nba/games/' + id(100) + '/box', f.boxes[0], capture, { httpStatus: 206 });
  assert.throws(() => normalizeBigBalls(f.files), /HTTP status or SHA-256 mismatch/);
  f.write(f.files.firstBoxStem, '/v1/nba/games/' + id(101) + '/box', f.boxes[0]);
  assert.throws(() => normalizeBigBalls(f.files), /batch box files/);
});

test('uses actual joined retrieval times for strict cutoffs even when the provider reports earlier revisions', t => {
  const f = fixture(t);
  f.writeBox(0, '2026-10-01T00:00:00Z');
  assert.throws(() => normalizeBigBalls(f.files), /does not follow the provider kickoff/);
  f.writeBox(0, '2027-01-01T00:00:00Z');
  const early = normalizeBigBalls({ ...f.files, cutoffUtc: '2026-12-01T10:00:00.000Z' });
  assert.equal(early.dataset.appearances.length, 0);
  const mid = normalizeBigBalls({ ...f.files, cutoffUtc: '2026-12-02T00:00:00Z' });
  assert.equal(mid.dataset.appearances.length, 19);
  assert.equal(mid.dataset.sources.length, 22);
  assert.equal(mid.report.excludedByCutoff.length, 1);
  assert.ok(mid.report.excludedByCutoff[0].strictEligibility.blockers.includes('snapshot_not_observed_before_cutoff'));
  const boundary = normalizeBigBalls({ ...f.files, cutoffUtc: '2027-01-01T00:00:00Z' });
  assert.equal(boundary.dataset.appearances.length, 19);
});

test('applies the playing-time model-input range without losing provider values', t => {
  const f = fixture(t);
  const cases = [
    { minutes: 61, seconds_played: null, status: 'out_of_range_playing_time', precision: null },
    { minutes: 60, seconds_played: 3601, status: 'out_of_range_playing_time', precision: null },
    { minutes: 60, seconds_played: 3600, status: 'played', precision: 'exact_seconds' },
    { minutes: 60, seconds_played: null, status: 'played', precision: 'whole_minutes' },
    { minutes: 0, seconds_played: 1, status: 'played', precision: 'exact_seconds' },
    { minutes: 0, seconds_played: 0, status: 'no_positive_play_time', precision: 'exact_seconds' },
    { minutes: null, seconds_played: null, status: 'missing_minutes', precision: null }
  ];
  for (const [index, time] of cases.entries()) {
    const { minutes, seconds_played } = time;
    Object.assign(f.boxes[index].data.away[0], { minutes, seconds_played });
    f.writeBox(index);
  }

  const { dataset, report } = normalizeBigBalls(f.files);
  for (const [index, time] of cases.entries()) {
    const row = dataset.appearances[index].boxPlayers.find(person => person.player.nativeId === other);
    assert.deepEqual(row.minutes, {
      status: time.status, wholeMinutes: time.minutes, exactSeconds: time.seconds_played, precision: time.precision
    });
    assert.equal(row.originalBoxRow.minutes, time.minutes);
    assert.equal(row.originalBoxRow.seconds_played, time.seconds_played);
  }
  assert.equal(report.otherPlayers.participation.out_of_range_playing_time, 2);
  assert.equal(report.otherPlayers.participation.missing_minutes, 1);
  assert.equal(report.otherPlayers.participation.no_positive_play_time, 1);
  assert.equal(report.otherPlayers.descriptiveCandidates, 16);
});
