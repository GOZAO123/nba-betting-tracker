import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contract, buildBigBallsResearch } from '../tools/bigballs-prospective-research.mjs';
import { buildPlayerStatisticalFeatures } from '../player-statistical-features.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { estimateMarketProbabilities } from '../market-probabilities.mjs';

const origin = 'https://api.bigballsdata.com';
const id = n => '22222222-3333-4444-8555-' + String(n).padStart(12, '0');
const player = id(1), team = id(2), away = id(3);
const capture = '2026-11-01T10:00:00.000Z';
const day = n => '2026-10-' + String(n).padStart(2, '0');
const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T14:00:00Z') });
  const root = mkdtempSync(join(tmpdir(), 'bigballs-research-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rawEvidence = Object.fromEntries(['lookupStem', 'logStem', 'matchStem', 'firstBoxStem', 'batchDirectory']
    .map(name => [name, join(root, name)]));
  mkdirSync(rawEvidence.batchDirectory);
  const request = { contract, subjectKey: 'bigballs:nba:player:' + player, cutoffUtc: '2026-11-02T00:00:00Z',
    rawEvidence, syntheticLines: Object.fromEntries(markets.map((market, i) =>
      [market, { kind: 'synthetic_research', value: i + 0.5 }])) };
  const games = Array.from({ length: 20 }, (_, i) => ({
    id: id(100 + i), match_id: id(100 + i), home: { id: team }, away: { id: away, short_name: 'SYN', name: 'Synthetic' },
    sport: 'basketball', league: 'NBA', season: 2026, status: 'finished', season_type: 'Regular Season',
    game_date: day(i + 1), kickoff_utc: day(i + 2) + 'T02:00:00Z', time_precision: 'timestamp'
  }));
  const log = games.map((game, i) => ({ date: game.game_date, abbr: 'SYN', opponent: 'Synthetic',
    postseason: false, min_played: 30, pts: 10 + i, reb: 2, ast: 3, fg3m: 1 }));
  const boxes = games.map((game, i) => ({
    data: { home: [{ player_id: player, name: 'Jalen Brunson', points: 10 + i, rebounds: 2,
      assists: 3, three_pointers_made: 1, minutes: 30, seconds_played: i === 0 ? null : 1801 }], away: [] },
    meta: { box_available: true, players_returned: 1, players_unassigned: 0,
      box_rows_revised: i === 0 ? 1 : 0, box_first_written_at: day(25) + 'T00:00:00Z' }
  }));
  function write(stem, path, payload, retrievedAtUtc = capture) {
    const bytes = Buffer.from(JSON.stringify(payload));
    writeFileSync(stem + '.body', bytes);
    writeFileSync(stem + '.json', JSON.stringify({ requestUrl: origin + path, httpStatus: 200, retrievedAtUtc,
      sha256: createHash('sha256').update(bytes).digest('hex') }));
  }
  const saveLog = () => write(rawEvidence.logStem, '/v1/players/' + player + '/gamelog?season=2026',
    { data: [...log].reverse() });
  const saveGames = () => write(rawEvidence.matchStem,
    '/v1/matches?sport=basketball&league=nba&season=2026&team=' + team + '&type=REG&status=finished&limit=200&offset=0',
    { data: [...games].reverse(), pagination: { offset: 0, limit: 200, total: 20 },
      meta: { source_precedence: { key: 'canonical_game_id', rule: 'Synthetic provenance' } } });
  function saveBox(i, observed) {
    const stem = i === 0 ? rawEvidence.firstBoxStem : join(rawEvidence.batchDirectory, games[i].match_id);
    write(stem, '/v1/nba/games/' + games[i].match_id + '/box', boxes[i], observed);
  }
  write(rawEvidence.lookupStem, '/v1/players?sport=basketball&league=nba&name=brunson',
    { pagination: { offset: 0, total: 1 }, data: [{ id: player, name: 'Jalen Brunson', team_id: team,
      team_name: 'New York Knicks', sport: 'basketball', league_name: 'NBA' }] });
  saveLog(); saveGames(); boxes.forEach((_, i) => saveBox(i));
  return { request, games, log, boxes, saveLog, saveGames, saveBox };
}

test('cutoff excludes unseen, equal and revised snapshots and rejects future requests', t => {
  const { request, saveBox } = fixture(t);
  for (const cutoffUtc of ['2026-10-31T00:00:00Z', capture]) {
    const report = buildBigBallsResearch({ ...request, cutoffUtc });
    assert.equal(report.eligibility.admittedAppearances, 0);
    assert.equal(report.eligibility.excludedByCutoff.length, 20);
  }
  saveBox(0, '2026-11-03T00:00:00Z');
  const report = buildBigBallsResearch(request);
  assert.equal(report.eligibility.admittedAppearances, 19);
  assert.equal(report.provenance.sources.length, 22);
  assert.equal(report.eligibility.excludedByCutoff[0].match.nativeId, id(100));
  assert.throws(() => buildBigBallsResearch({ ...request, cutoffUtc: new Date(Date.now() + 60000).toISOString() }),
    /no later than generation/);
});

test('windows, playing-time precision, eight markets and synthetic models match the engines', t => {
  const { request } = fixture(t);
  const report = buildBigBallsResearch(request);
  const expectedEvents = Array.from({ length: 5 }, (_, i) => 'bigballs:nba:match:' + id(115 + i));
  assert.deepEqual(report.features.windows.last5.eventIds, expectedEvents);
  assert.equal(report.features.windows.last10.appearanceCount, 10);
  assert.equal(report.features.windows.last20.appearanceCount, 20);
  assert.equal(report.provenance.appearances[0].subjectAppearance.minutes.precision, 'whole_minutes');
  assert.equal(report.provenance.appearances[1].subjectAppearance.minutes.exactSeconds, 1801);
  assert.equal(report.provenance.appearances[0].providerBoxMetadata.box_rows_revised, 1);
  assert.equal(report.eligibility.strictEspnForecastEligibleAppearances, 0);
  const lines = Object.fromEntries(Object.entries(request.syntheticLines).map(([m, line]) => [m, line.value]));
  const profile = buildPlayerStatisticalFeatures({ athleteId: 'fixture', season: 2027, cutoff: 100,
    lines, appearances: Array.from({ length: 20 }, (_, i) => ({
      id: 'm' + i, athleteId: 'fixture', season: 2027, date: i, completedAt: 50 + i, completed: true, played: true,
      stats: { PTS: 10 + i, REB: 2, AST: 3, '3PT': 1, MIN: i === 0 ? 30 : 1801 / 60 }
    })) });
  const projection = projectPlayerMarkets(profile);
  const probabilities = estimateMarketProbabilities({ profile, projection, lines: request.syntheticLines });
  for (const market of markets) {
    assert.equal(report.features.windows.last20.markets[market].mean, profile.windows.last20.markets[market].mean);
    assert.equal(report.projection.markets[market].projection, projection.markets[market].projection);
    assert.ok(report.projection.markets[market].eligible);
    assert.equal(report.probabilityDemonstrations.markets[market].line.kind, 'synthetic_research');
    assert.deepEqual(report.probabilityDemonstrations.markets[market].models, probabilities.markets[market].models);
  }
  for (const row of report.provenance.appearances) {
    assert.equal(row.chronology.actualTipOffUtc, null);
    assert.equal(row.chronology.verifiedPlayedUtcDay, null);
  }
  assert.doesNotMatch(JSON.stringify([report.features, report.projection, report.probabilityDemonstrations]), /"(date|completedAt|startAt|cutoff|trainingEvidence|restDays|elapsedHours)":/);
});

test('rejects namespaces, edited summaries, bookmaker lines and mismatched raw identities', t => {
  const { request, boxes, saveBox } = fixture(t);
  assert.throws(() => buildBigBallsResearch({ ...request, subjectKey: 'espn:nba:player:123' }), /namespaced/);
  assert.throws(() => buildBigBallsResearch({ ...request, subjectKey: 'bigballs:nba:player:' + id(19) }), /conflicts/);
  assert.throws(() => buildBigBallsResearch({ ...request, dataset: { appearances: [] } }), /version 1/);
  assert.throws(() => buildBigBallsResearch({ ...request, syntheticLines: {
    PTS: { kind: 'observed_bookmaker', value: 20.5 }
  } }), /explicitly synthetic/);
  boxes[0].data.home[0].player_id = id(19);
  saveBox(0);
  assert.throws(() => buildBigBallsResearch(request), /Subject box identity/);
  appendFileSync(request.rawEvidence.firstBoxStem + '.body', ' ');
  assert.throws(() => buildBigBallsResearch(request), /SHA-256 mismatch/);
});

test('rejects duplicate matches and same-day appearances even when opponents differ', t => {
  const { request, games, log, saveGames, saveLog } = fixture(t);
  const original = games[1].match_id;
  games[1].match_id = games[0].match_id;
  games[1].id = games[0].id;
  saveGames();
  assert.throws(() => buildBigBallsResearch(request), /Duplicate or conflicting match/);
  games[1].match_id = original;
  games[1].id = original;
  games[1].game_date = games[0].game_date;
  games[1].away = { id: id(7), short_name: 'ALT', name: 'Second Synthetic Opponent' };
  Object.assign(log[1], { date: log[0].date, abbr: 'ALT', opponent: 'Second Synthetic Opponent' });
  saveGames();
  saveLog();
  assert.throws(() => buildBigBallsResearch(request), /Ambiguous or unresolved provider-local game date/);
});
