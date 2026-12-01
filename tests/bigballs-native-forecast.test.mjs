import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync, appendFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contract } from '../tools/bigballs-prospective-research.mjs';

const origin = 'https://api.bigballsdata.com';
const id = n => '22222222-3333-4444-8555-' + String(n).padStart(12, '0');
const player = id(1), team = id(2), away = id(3);
const capture = '2026-11-01T10:00:00.000Z';
const day = n => '2026-10-' + String(n).padStart(2, '0');
const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];

function fixture(t, reuseClock = false) {
  if (!reuseClock) t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T14:00:00Z') });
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

import { contract as forecastContract, freezeNativeForecast, recordNativeTiming, reconcileNativeResult,
  evaluateNativeForecasts } from '../tools/bigballs-native-forecast.mjs';
import { fixturePath, readArtifact, recent } from '../tools/bigballs-native-evidence.mjs';

function pilot(t, datasetKind = 'synthetic', options = {}) {
  const { request } = fixture(t, options.reuseClock);
  if (options.now !== undefined) t.mock.timers.setTime(options.now);
  const root = mkdtempSync(join(tmpdir(), 'native-forecast-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, 'forecast');
  mkdirSync(directory);
  const now = Date.now();
  const target = { matchId: id(900), playerId: player, teamId: team, homeTeamId: team, awayTeamId: away,
    scheduledStartAt: options.scheduledStartAt ?? now + 30 * 60000, seasonStartingYear: 2026, gameDate: '2026-12-01' };
  const game = { id: target.matchId, match_id: target.matchId, home: { id: team }, away: { id: away },
    season: 2026, season_type: 'Regular Season', game_date: target.gameDate, status: 'scheduled', sport: 'basketball',
    league: 'NBA', time_precision: 'timestamp', kickoff_utc: new Date(target.scheduledStartAt).toISOString() };
  const membership = { data: { home: [{ player_id: player }], away: [] }, meta: { cached: false } };
  const profile = { data: { id: player, sport: 'basketball', current_team_id: team },
    meta: { cached: true, cache_age_ms: 120000 } };
  const box = { data: { home: [{ player_id: player, minutes: 31, seconds_played: 1840,
    points: 15, rebounds: 0, assists: 3, three_pointers_made: 1 }], away: [] },
  meta: { players_returned: 1, players_unassigned: 0, box_available: true, box_rows_revised: 0 } };
  function artifact(name, path, payload, time) {
    const stem = join(root, name);
    const bytes = Buffer.from(JSON.stringify(payload));
    writeFileSync(stem + '.body', bytes);
    writeFileSync(stem + '.json', JSON.stringify({ requestUrl: origin + path, httpStatus: 200, datasetKind, acquisitionRef: 'fixture:'+name,
      sha256: createHash('sha256').update(bytes).digest('hex'), retrievedAtUtc: new Date(time).toISOString() }));
    return { stem, sourceRef: name };
  }
  function lifecycle(name, options = {}, time = Date.now(), initial = false) {
    const { rows = [{ ...game, ...options }], meta = { cached: false }, pagination } = options;
    return artifact(name, fixturePath(target, initial), { data: rows, meta, pagination }, time);
  }
  function saveMembership(time = now - 1000) {
    return artifact('lineup', '/v1/nba/games/' + target.matchId + '/lineups', membership, time);
  }
  const saveProfile = time => artifact('profile', '/v1/players/' + player + '/profile', profile, time);
  const { batchDirectory, ...historyStems } = request.rawEvidence;
  const historyAcquisition = [...Object.values(historyStems), ...readdirSync(batchDirectory)
    .filter(name => name.endsWith('.json')).map(name => join(batchDirectory, name.slice(0, -5)))].map((stem, index) => {
    const { requestUrl, sha256, retrievedAtUtc } = JSON.parse(readFileSync(stem + '.json', 'utf8'));
    return { requestUrl, rawSha256: sha256, retrievedAtUtc, datasetKind, acquisitionRef: 'fixture:history:' + index };
  });
  const input = { contract: forecastContract, datasetKind, historyAcquisition, target, cutoffUtc: new Date(now - 100).toISOString(),
    rawHistory: request.rawEvidence, syntheticLines: { ...request.syntheticLines, PTS: { kind: 'synthetic_research', value: 15 } },
    fixture: lifecycle('discovery', {}, now - 2000, true), membership: saveMembership() };
  function reviewedTiming(lifecycle, claimFields) {
    const independent = claimFields.kind === 'independent_actual_tipoff';
    const originalFile = independent ? join(root, 'independent-evidence') : lifecycle.stem + '.body';
    if (independent) writeFileSync(originalFile, 'synthetic independent clock ' + claimFields.actualTipOffAt);
    const claim = { contract: forecastContract, datasetKind, acquisitionRef: 'fixture:' + lifecycle.sourceRef, matchId: target.matchId, homeTeamId: team, awayTeamId: away,
      scheduledStartAt: target.scheduledStartAt, reviewRef: 'synthetic:review', sourceRef: independent ? 'synthetic:independent' : lifecycle.sourceRef,
      observedAt: Date.now(), reviewedAt: Date.now(), rawSha256: createHash('sha256')
        .update(readFileSync(originalFile)).digest('hex'), ...claimFields };
    const reviewFile = join(root, 'review.json');
    const bytes = Buffer.from(JSON.stringify(claim));
    writeFileSync(reviewFile, bytes);
    return { reviewFile, originalFile, reviewSha256: createHash('sha256').update(bytes).digest('hex') };
  }
  function finalBox(name = 'box') {
    return artifact(name, '/v1/nba/games/' + target.matchId + '/box', box, Date.now());
  }
  return { directory, input, target, now, lifecycle, membership, saveMembership, profile, saveProfile, box, finalBox, reviewedTiming };
}

test('freezes eight models and baselines, reconciles and scores a qualified synthetic result once', t => {
  const p = pilot(t);
  const frozen = freezeNativeForecast(p.input, p.directory);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /existing frozen forecast/);
  const snapshot = frozen.forecast.value;
  assert.equal(snapshot.target.actualTipOffUtc, null);
  for (const market of markets) {
    assert.equal(snapshot.projection.markets[market].eligible, true);
    assert.ok(Number.isFinite(snapshot.baselines[market].last20));
    assert.ok(Number.isFinite(snapshot.baselines[market].last5));
    assert.equal(snapshot.syntheticProbabilities.markets[market].line.kind, 'synthetic_research');
  }
  t.mock.timers.setTime(p.now + 1000);
  const pre = p.lifecycle('pre');
  assert.equal(recordNativeTiming({ datasetKind: 'synthetic', lifecycle: pre }, p.directory).value.category, 'schedule_only');
  const review = p.reviewedTiming(pre, { kind: 'provider_nonstarted', effectiveAt: Date.now() });
  assert.equal(recordNativeTiming({ datasetKind: 'synthetic', lifecycle: pre, review }, p.directory, review.reviewSha256).value.category, 'provider_nonstarted_after_preservation');
  t.mock.timers.setTime(p.target.scheduledStartAt + 3 * 3600000);
  const lifecycle = p.lifecycle('final', { status: 'finished' });
  const result = reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox() }, p.directory);
  assert.equal(result.value.actuals.PRA, 18);
  assert.equal(result.value.actuals.REB, 0);
  assert.equal(reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox() }, p.directory).sha256, result.sha256);
  const evaluation = evaluateNativeForecasts([p.directory]);
  assert.equal(evaluation.distinctGames, 1);
  const group = evaluation.groups.provider_nonstarted_after_preservation.played;
  assert.equal(group.distinctGames, 1);
  assert.equal(group.markets.PTS.point.challengerComparisons.M0.pairedCount, 1);
  assert.equal(group.markets.PTS.point.challengerComparisons.M1.pairedCount, 1);
  assert.ok(Number.isFinite(group.markets.PTS.errors[0].byModel.M3.squared));
  assert.equal(group.markets.PTS.probability.integer.models.P0.pairedEvaluationCount, 1);
  assert.equal(group.markets.PTS.probability.half_point.models.P0.pairedEvaluationCount, 0);
  assert.ok(Number.isFinite(group.markets.PTS.probability.integer.models.P0.scores.brier));
  t.diagnostic(JSON.stringify({ distinctGames: evaluation.distinctGames, markets: Object.keys(group.markets),
    pts: { actual: result.value.actuals.PTS, line: snapshot.syntheticProbabilities.markets.PTS.line,
      paired: group.markets.PTS.point.challengerComparisons.M0.pairedCount,
      error: group.markets.PTS.errors[0].byModel.M3,
      integerBrier: group.markets.PTS.probability.integer.models.P0.scores.brier } }));
  assert.throws(() => evaluateNativeForecasts([p.directory, p.directory]), /Duplicate forecast/);
  const original = readFileSync(join(p.directory, 'forecast.json'), 'utf8');
  p.box.data.home[0].points++;
  p.box.meta.box_rows_revised = 1;
  t.mock.timers.tick(1000);
  const revised = reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox('revised') }, p.directory);
  assert.equal(revised.value.previousSha256, result.sha256);
  assert.equal(revised.value.revision, 2);
  assert.equal(revised.value.actuals.PRA, 19);
  assert.equal(readFileSync(join(p.directory, 'forecast.json'), 'utf8'), original);
});

test('rejects late, stale, ambiguous, conflicting, unavailable and tampered target evidence', t => {
  const p = pilot(t);
  assert.throws(() => freezeNativeForecast({ ...p.input, cutoffUtc: new Date(p.now + 1).toISOString() }, p.directory),
    /future/);
  assert.throws(() => freezeNativeForecast({ ...p.input, cutoffUtc: new Date(p.now - 1000).toISOString() }, p.directory),
    /precede/);
  p.input.membership = p.saveMembership(p.now + 1);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /observation time mismatch/);
  p.membership.meta.as_of = new Date(p.now - 6 * 60000).toISOString();
  p.input.membership = p.saveMembership();
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /effective status is stale/);
  delete p.membership.meta.as_of;
  p.input.membership = p.saveMembership(p.now - 6 * 60000);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /stale/);
  p.membership.meta.cached = true;
  p.input.membership = p.saveMembership();
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /Cached/);
  p.membership.meta.cached = false;
  p.membership.data.away.push({ player_id: player });
  p.input.membership = p.saveMembership();
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /ambiguous game-specific/);
  p.membership.data.home = [];
  p.input.membership = p.saveMembership();
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /game-specific membership/);
  p.membership.data.home = [{ player_id: player }];
  p.membership.data.away = [];
  p.input.membership = p.saveMembership();
  const verified = p.input.fixture;
  p.input.fixture = p.lifecycle('invalid', { match_id: id(901) }, p.now - 2000, true);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /Conflicting/);
  p.input.fixture = p.lifecycle('teams', { away: { id: id(999) } }, p.now - 2000, true);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /Conflicting/);
  p.input.fixture = verified;
  appendFileSync(verified.stem + '.body', ' ');
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /fingerprint/);
});

test('does not score unqualified timing and quarantines explicit schedule changes and early actual start', t => {
  const p = pilot(t);
  freezeNativeForecast(p.input, p.directory);
  t.mock.timers.setTime(p.now + 2000);
  const cached = p.lifecycle('cached', { meta: { cached: true } });
  const cachedReview = p.reviewedTiming(cached, { kind: 'provider_nonstarted', effectiveAt: Date.now() });
  assert.throws(() => recordNativeTiming({ datasetKind: 'synthetic', lifecycle: cached, review: cachedReview },
    p.directory, cachedReview.reviewSha256), /Cached/);
  const earlyPre = p.lifecycle('early-pre');
  const earlyPreReview = p.reviewedTiming(earlyPre, { kind: 'provider_nonstarted', effectiveAt: p.now - 1 });
  assert.throws(() => recordNativeTiming({ datasetKind: 'synthetic', lifecycle: earlyPre, review: earlyPreReview }, p.directory), /pin mismatch/);
  assert.throws(() => recordNativeTiming({ datasetKind: 'synthetic', lifecycle: earlyPre, review: earlyPreReview },
    p.directory, earlyPreReview.reviewSha256), /unsupported/);
  t.mock.timers.setTime(p.target.scheduledStartAt + 3 * 3600000);
  const lifecycle = p.lifecycle('final', { status: 'finished' });
  reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox() }, p.directory);
  assert.equal(evaluateNativeForecasts([p.directory]).groups.schedule_only.played.scored, false);
  const actualLater = p.reviewedTiming(lifecycle, { kind: 'independent_actual_tipoff',
    actualTipOffAt: p.target.scheduledStartAt + 1000 });
  assert.equal(recordNativeTiming({ datasetKind: 'synthetic', lifecycle, review: actualLater }, p.directory, actualLater.reviewSha256).value.category, 'independent_pre_tipoff');
  const early = p.reviewedTiming(lifecycle, { kind: 'independent_actual_tipoff', actualTipOffAt: p.now - 1 });
  assert.equal(recordNativeTiming({ datasetKind: 'synthetic', lifecycle, review: early }, p.directory, early.reviewSha256).value.category, 'quarantined');
  assert.equal(evaluateNativeForecasts([p.directory]).groups.quarantined.played.scored, false);
  assert.equal(reconcileNativeResult({ datasetKind: 'synthetic', lifecycle: p.lifecycle('postponed', { status: 'postponed' }) },
    p.directory).value.status, 'schedule_conflict');
  assert.equal(reconcileNativeResult({ datasetKind: 'synthetic', lifecycle: p.lifecycle('rescheduled', {
    kickoff_utc: new Date(p.target.scheduledStartAt + 3600000).toISOString()
  }) }, p.directory).value.status, 'schedule_conflict');
});

test('preserves missing, explicit DNP, invalid statistics, zero-time and identity conflicts as separate outcomes', t => {
  const p = pilot(t);
  freezeNativeForecast(p.input, p.directory);
  t.mock.timers.setTime(p.target.scheduledStartAt + 3 * 3600000);
  const lifecycle = p.lifecycle('final', { status: 'finished' });
  assert.equal(reconcileNativeResult({ datasetKind: 'synthetic', lifecycle }, p.directory).value.status, 'missing_box');
  const row = p.box.data.home[0];
  const cases = [
    ['missing_player', [{ ...row, player_id: id(999) }], []],
    ['identity_conflict', [row], [row]],
    ['identity_conflict', [], [row]],
    ['unresolved_participation', [{ ...row, minutes: 0, seconds_played: 0 }], []],
    ['explicit_dnp', [{ player_id: player, did_not_play: true }], []],
    ['participation_conflict', [{ ...row, did_not_play: true }], []],
    ['incomplete_statistics', [{ ...row, points: null }], []]
  ];
  for (const [index, [status, home, away]] of cases.entries()) {
    p.box.data.home = home;
    p.box.data.away = away;
    p.box.meta.players_returned = home.length + away.length;
    t.mock.timers.tick(1000);
    const entry = reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox('box-' + index) }, p.directory);
    assert.equal(entry.value.status, status);
    assert.equal(entry.value.actuals, undefined);
  }
  const path = join(p.directory, 'forecast.json');
  writeFileSync(path, readFileSync(path, 'utf8').replace('schedule_only', 'independent_pre_tipoff'));
  assert.throws(() => evaluateNativeForecasts([p.directory]), /edited forecast/);
});

test('requires consistent dataset classifications and isolates evaluation without changing models', t => {
  const synthetic = pilot(t);
  const { datasetKind, ...unclassified } = synthetic.input;
  assert.throws(() => freezeNativeForecast(unclassified, synthetic.directory), /Explicit forecast dataset/);
  const acquisition = synthetic.input.historyAcquisition;
  const original = acquisition[0].datasetKind;
  acquisition[0].datasetKind = 'genuine';
  assert.throws(() => freezeNativeForecast(synthetic.input, synthetic.directory), /Conflicting historical dataset/);
  acquisition[0].datasetKind = original;
  assert.throws(() => freezeNativeForecast({ ...synthetic.input, historyAcquisition: undefined }, synthetic.directory),
    /Missing or incomplete historical acquisition/);
  const sidecar = synthetic.input.membership.stem + '.json';
  const originalMetadata = JSON.parse(readFileSync(sidecar, 'utf8'));
  delete originalMetadata.datasetKind;
  writeFileSync(sidecar, JSON.stringify(originalMetadata));
  assert.throws(() => freezeNativeForecast(synthetic.input, synthetic.directory), /artifact dataset classification/);
  synthetic.input.membership = synthetic.saveMembership();
  const first = freezeNativeForecast(synthetic.input, synthetic.directory).forecast.value;
  assert.equal(first.datasetKind, 'synthetic');
  assert.equal(first.historicalProvenance.sources.every(source => source.datasetKind === 'synthetic'), true);
  assert.throws(() => recordNativeTiming({}, synthetic.directory), /operation dataset classification/);
  assert.throws(() => reconcileNativeResult({ datasetKind: 'genuine' }, synthetic.directory), /operation dataset classification/);
  assert.equal(evaluateNativeForecasts([synthetic.directory]).datasetKind, 'synthetic');

  t.mock.timers.reset();
  // Only test data is involved. The second fixture simulates the genuine custody label.
  const labelled = pilot(t, 'genuine');
  const second = freezeNativeForecast(labelled.input, labelled.directory).forecast.value;
  assert.equal(second.datasetKind, 'genuine');
  assert.deepEqual(second.projection, first.projection);
  assert.deepEqual(second.baselines, first.baselines);
  assert.deepEqual(second.syntheticProbabilities, first.syntheticProbabilities);
  assert.equal(evaluateNativeForecasts([labelled.directory]).datasetKind, 'genuine');
  assert.throws(() => evaluateNativeForecasts([synthetic.directory, labelled.directory]), /Mixed forecast dataset/);
});

test('effective source time may expire after initial checks but before preservation', t => {
  const p = pilot(t);
  p.membership.meta.as_of = new Date(p.now - 5 * 60000 + 1000).toISOString();
  p.input.membership = p.saveMembership();
  let calls = 0;
  t.mock.method(Date, 'now', () => ++calls >= 5 ? p.now + 1000 : p.now);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /write missed deadline/);
  const unsealed = JSON.parse(readFileSync(join(p.directory, 'forecast.json'), 'utf8'));
  assert.equal(unsealed.value.deadline, p.now + 1000);
  assert.throws(() => evaluateNativeForecasts([p.directory]), /seal\.json/);
});

for (const actualFirst of [true, false]) {
  test('quarantines equal-time contradictory reviewed timing claims, actual first: ' + actualFirst, t => {
    const p = pilot(t);
    freezeNativeForecast(p.input, p.directory);
    const effectiveAt = p.now + 2000;
    t.mock.timers.setTime(effectiveAt + 1);
    function save(kind) {
      const lifecycle = p.lifecycle(kind);
      const review = p.reviewedTiming(lifecycle, kind === 'provider_nonstarted'
        ? { kind, effectiveAt } : { kind, actualTipOffAt: effectiveAt });
      return recordNativeTiming({ datasetKind: 'synthetic', lifecycle, review }, p.directory, review.reviewSha256);
    }
    const first = save(actualFirst ? 'independent_actual_tipoff' : 'provider_nonstarted');
    t.mock.timers.tick(1000);
    const second = save(actualFirst ? 'provider_nonstarted' : 'independent_actual_tipoff');
    assert.equal(second.value.category, 'quarantined');
    assert.equal(second.value.quarantineReason, 'actual_tipoff_at_or_before_nonstarted_evidence');
    assert.equal(second.value.previousSha256, first.sha256);
    assert.ok(first.value.reviewSha256 && second.value.reviewSha256);
    assert.ok(first.value.claim.rawSha256 && second.value.claim.rawSha256);
    assert.equal(evaluateNativeForecasts([p.directory]).groups.quarantined.pending_result.scored, false);
  });
}

function eveningPilot(t) {
  const evening = Date.parse('2026-12-01T22:00:00Z');
  const p = pilot(t, 'synthetic', { now: evening, scheduledStartAt: Date.parse('2026-12-02T03:00:00Z') });
  p.input.evidencePolicy = 'evening-research:v1';
  p.input.fixture = p.lifecycle('evening-fixture', {}, evening - 2 * 3600000, true);
  p.input.membership = p.saveProfile(evening - 8 * 3600000);
  return p;
}

function nestedProfilePilot(t) {
  const p = eveningPilot(t);
  const profileTime = p.now - 1000;
  const asOf = new Date(profileTime - 1000).toISOString();
  p.profile.data = { player: { id: player, sport: 'basketball', league: 'NBA', current_team: { id: team } },
    as_of: asOf };
  p.profile.meta = { cached: false, cache_age_ms: 0 };
  const run = () => {
    p.input.membership = p.saveProfile(profileTime);
    return freezeNativeForecast(p.input, p.directory).forecast.value.receipts[1];
  };
  return { p, profileTime, asOf, run };
}

test('accepts nested NBA profile and records the effective timestamp from data.as_of', t => {
  const { p, asOf, run } = nestedProfilePilot(t);
  p.profile.meta.as_of = asOf.replace('.000Z', 'Z');
  const receipt = run();
  assert.equal(receipt.providerReportedAsOf, asOf);
  assert.equal(receipt.freshness.effectiveAt, Date.parse(asOf));
  assert.equal(receipt.freshness.upstreamFreshness, 'provider_reported_effective_time');
});

test('rejects wrong or conflicting nested profile player, team, sport and league', t => {
  const { p, run } = nestedProfilePilot(t);
  const valid = p.profile.data;
  for (const data of [
    { ...valid, player: { ...valid.player, id: away } },
    { ...valid, player: { ...valid.player, current_team: { id: away } } },
    { ...valid, player_id: away },
    { ...valid, current_team_id: away },
    { ...valid, player: { ...valid.player, team_id: away } },
    { ...valid, sport: 'football' },
    { ...valid, player: { ...valid.player, league: 'WNBA' } }
  ]) {
    p.profile.data = data;
    assert.throws(run, /membership is unsupported or conflicts/);
  }
});

test('rejects inconsistent nested profile effective timestamps', t => {
  const { p, asOf, run } = nestedProfilePilot(t);
  p.profile.meta.data_as_of = asOf.replace('.000Z', '.000001Z');
  assert.throws(run, /Conflicting player profile effective timestamps/);
  delete p.profile.meta.data_as_of;
  p.profile.data.as_of = 'invalid';
  assert.throws(run, /Invalid UTC timestamp/);
});

for (const skewMs of [72, 2000]) {
  test('accepts ' + skewMs + ' ms of evening profile skew using local retrieval for freshness', t => {
    const { p, profileTime, run } = nestedProfilePilot(t);
    const asOf = new Date(profileTime + skewMs).toISOString();
    p.profile.data.as_of = asOf;
    const receipt = run();
    assert.equal(receipt.providerReportedAsOf, asOf);
    assert.equal(receipt.retrievedAtUtc, new Date(profileTime).toISOString());
    assert.equal(receipt.freshness.providerClockSkewMs, skewMs);
    assert.equal(receipt.freshness.deadline, profileTime + 24 * 3600000);
  });
}

test('rejects evening profile skew immediately above the two-second boundary', t => {
  const { p, profileTime, run } = nestedProfilePilot(t);
  p.profile.data.as_of = new Date(profileTime + 2000).toISOString().replace('.000Z', '.000000001Z');
  assert.throws(run, /exceeds the two-second clock skew tolerance/);
});

test('keeps strict and evening fixture freshness checks independent of profile clock skew', t => {
  const { p, profileTime, run } = nestedProfilePilot(t);
  const path = '/v1/players/' + player + '/profile';
  const asOf = new Date(profileTime + 72).toISOString();
  p.profile.data.as_of = asOf;
  const profile = readArtifact(p.saveProfile(profileTime), path, p.now, 'synthetic');
  assert.throws(() => recent(profile, p.now), /stale or inconsistent/);
  p.input.fixture = p.lifecycle('future-fixture', { meta: { cached: false, as_of: asOf } }, profileTime, true);
  assert.throws(run, /Effective time follows retrieval/);
});

test('rejects stale nested profile evidence even when its receipt is recent', t => {
  const { p, run } = nestedProfilePilot(t);
  p.profile.data.as_of = new Date(p.now - 24 * 3600000).toISOString();
  assert.throws(run, /Evening evidence is stale/);
});

test('evening selects the exact match from a broad UTC page and reconciles on the same UTC date route', t => {
  const p = eveningPilot(t);
  const match = JSON.parse(readFileSync(p.input.fixture.stem + '.body', 'utf8')).data[0];
  p.target.fixtureUtcDate = '2026-12-02';
  const others = Array.from({ length: 7 }, (_, index) => ({ ...match, id: id(910 + index), match_id: id(910 + index) }));
  const page = (name, row, rows = [...others, row], total = rows.length) =>
    p.lifecycle(name, { rows, pagination: { offset: 0, limit: 100, total } }, Date.now() - 2000, true);
  const run = () => freezeNativeForecast(p.input, p.directory);
  assert.equal(fixturePath(p.target), '/v1/matches?sport=basketball&league=nba&date=2026-12-02&limit=100&offset=0');
  assert.throws(run, /Artifact URL/);
  p.input.fixture = page('broad-missing', match, others);
  assert.throws(run, /Missing or ambiguous target fixture/);
  p.input.fixture = page('broad-duplicate', match, [...others, match, { ...match, id: id(999) }]);
  assert.throws(run, /Missing or ambiguous target fixture/);
  p.input.fixture = page('broad-incomplete', match, [...others, match], 9);
  assert.throws(run, /Incomplete or ambiguous fixture response/);
  p.input.fixture = page('broad-conflict', { ...match, game_date: '2026-12-02' });
  assert.throws(run, /Conflicting or unresolved scheduled fixture/);
  p.input.fixture = page('broad-scheduled', match);
  p.input.evidencePolicy = 'strict-pregame:v1';
  assert.throws(run, /requires evening mode/);
  p.input.evidencePolicy = 'evening-research:v1';
  const snapshot = run().forecast.value;
  assert.equal(snapshot.target.fixtureUtcDate, '2026-12-02');
  assert.equal(snapshot.target.gameDate, '2026-12-01');
  t.mock.timers.setTime(Date.parse('2026-12-02T09:00:00Z'));
  const lifecycle = page('broad-final', { ...match, status: 'finished' });
  const result = reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox() }, p.directory);
  assert.equal(result.value.status, 'played');
});

test('evening profile-only forecast at 22:00 Lisbon for 03:00 reconciles at 09:00 without overnight evidence', t => {
  const p = eveningPilot(t);
  const seal = freezeNativeForecast(p.input, p.directory);
  const snapshot = seal.forecast.value;
  assert.equal(new Date(seal.seal.value.preservedAt).toISOString(), '2026-12-01T22:00:00.000Z');
  assert.equal(snapshot.participationCondition, 'conditional_on_playing');
  assert.deepEqual(snapshot.evidencePolicy, { id: 'evening-research:v1', fixtureMaxAgeMs: 6 * 3600000,
    membershipMaxAgeMs: 24 * 3600000, preservationBufferMs: 600000,
    forecastHorizonMs: 12 * 3600000, membership: 'current_profile' });
  assert.equal(snapshot.receipts[0].freshness.upstreamFreshness, 'unknown');
  assert.equal(snapshot.receipts[1].freshness.cacheState, 'cached');
  assert.equal(snapshot.target.actualTipOffUtc, null);
  const strict = pilot(t, 'synthetic', { reuseClock: true });
  const strictForecast = freezeNativeForecast(strict.input, strict.directory).forecast.value;
  assert.deepEqual(snapshot.projection, strictForecast.projection);
  assert.deepEqual(snapshot.baselines, strictForecast.baselines);
  assert.deepEqual(snapshot.syntheticProbabilities, strictForecast.syntheticProbabilities);
  assert.throws(() => freezeNativeForecast(p.input, p.directory), /existing frozen forecast/);
  t.mock.timers.setTime(Date.parse('2026-12-02T09:00:00Z'));
  const lifecycle = p.lifecycle('morning-final', { status: 'finished' });
  const result = reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox() }, p.directory);
  assert.equal(result.value.status, 'played');
  const evaluation = evaluateNativeForecasts([p.directory]);
  assert.equal(evaluation.groups.schedule_only.played.scored, false);
  assert.equal(evaluation.scheduleOnlyDescriptive.interpretation, 'timing_unverified_descriptive_only');
  assert.equal(evaluation.scheduleOnlyDescriptive.distinctGames, 1);
  const { markets: scored } = evaluation.scheduleOnlyDescriptive.byEvidenceStatus.played;
  assert.equal(Object.keys(scored).length, 8);
  assert.equal(scored.PTS.point.models.M3.pairedCount, 1);
  assert.equal(scored.PTS.probability.integer.models.P0.pairedEvaluationCount, 1);
  assert.deepEqual(evaluation.groups.provider_nonstarted_after_preservation, {});
  assert.deepEqual(evaluation.groups.independent_pre_tipoff, {});
  t.diagnostic('Lisbon 22:00 seal → 03:00 scheduled → 09:00 reconciliation → 1 timing-unverified game, 0 qualified games.');
  t.mock.timers.tick(1000);
  p.box.data.home[0] = { player_id: player, did_not_play: true };
  reconcileNativeResult({ datasetKind: 'synthetic', lifecycle, box: p.finalBox('dnp') }, p.directory);
  assert.equal(evaluateNativeForecasts([p.directory]).scheduleOnlyDescriptive.byEvidenceStatus.explicit_dnp
    .markets.PTS.point.models.M3.pairedCount, 0);
});

test('enforces evening horizon and both clocks, and rejects unsupported or contradictory membership', t => {
  const p = eveningPilot(t);
  const run = () => freezeNativeForecast(p.input, p.directory);
  p.input.evidencePolicy = 'unknown';
  assert.throws(run, /Unknown forecast evidence policy/);
  p.input.evidencePolicy = 'evening-research:v1';
  p.input.target.scheduledStartAt = p.now + 12 * 3600000 + 1;
  assert.throws(run, /horizon/);
  p.input.target.scheduledStartAt = Date.parse('2026-12-02T03:00:00Z');
  const initial = p.input.fixture;
  p.input.fixture = p.lifecycle('six-hours', {}, p.now - 6 * 3600000, true);
  assert.throws(run, /Evening evidence is stale/);
  p.input.fixture = initial;
  p.input.membership = p.saveProfile(p.now - 24 * 3600000);
  assert.throws(run, /Evening evidence is stale/);
  p.profile.meta.as_of = new Date(p.now - 25 * 3600000).toISOString();
  p.input.membership = p.saveProfile(p.now - 1000);
  assert.throws(run, /Evening evidence is stale/);
  p.profile.meta.as_of = new Date(p.now - 60 * 60000).toISOString();
  p.profile.meta.cache_age_ms = 24 * 3600000;
  p.input.membership = p.saveProfile(p.now - 1000);
  assert.throws(run, /Evening evidence is stale/);
  p.profile.meta.cache_age_ms = 120000;
  p.profile.data.current_team_id = away;
  p.input.membership = p.saveProfile(p.now - 1000);
  assert.throws(run, /membership is unsupported or conflicts/);
  delete p.profile.data.current_team_id;
  p.profile.data.team_id = team;
  p.input.membership = p.saveProfile(p.now - 1000);
  assert.throws(run, /membership is unsupported or conflicts/);
  p.profile.data.current_team_id = team;
  p.profile.data.team = { id: away };
  p.input.membership = p.saveProfile(p.now - 1000);
  assert.throws(run, /membership is unsupported or conflicts/);
  delete p.profile.data.team;
  p.input.membership = p.saveProfile(p.now - 1000);
  p.membership.data.away.push({ player_id: player });
  p.input.supportingLineup = p.saveMembership();
  assert.throws(run, /ambiguous game-specific membership/);
  delete p.input.supportingLineup;
  assert.equal(run().forecast.value.receipts[1].freshness.upstreamFreshness, 'provider_reported_effective_time');
});

test('quarantines evening forecasts on schedule changes or contrary timing claims', t => {
  const p = eveningPilot(t);
  freezeNativeForecast(p.input, p.directory);
  t.mock.timers.setTime(p.now + 3000);
  const lifecycle = p.lifecycle('post-seal');
  const review = p.reviewedTiming(lifecycle, { kind: 'provider_nonstarted', effectiveAt: Date.now() });
  assert.equal(recordNativeTiming({ datasetKind: 'synthetic', lifecycle, review },
    p.directory, review.reviewSha256).value.category, 'provider_nonstarted_after_preservation');
  t.mock.timers.setTime(Date.parse('2026-12-02T09:00:00Z'));
  const morning = p.lifecycle('morning-final', { status: 'finished' });
  const contradiction = p.reviewedTiming(morning, { kind: 'independent_actual_tipoff', actualTipOffAt: p.now + 1000 });
  assert.equal(recordNativeTiming({ datasetKind: 'synthetic', lifecycle: morning, review: contradiction },
    p.directory, contradiction.reviewSha256).value.category, 'quarantined');
  assert.equal(reconcileNativeResult({ datasetKind: 'synthetic', lifecycle: p.lifecycle('postponed', { status: 'postponed' }) },
    p.directory).value.status, 'schedule_conflict');
  assert.equal(reconcileNativeResult({ datasetKind: 'synthetic', lifecycle: p.lifecycle('rescheduled', {
    kickoff_utc: '2026-12-02T04:00:00Z'
  }) }, p.directory).value.status, 'schedule_conflict');
  const evaluation = evaluateNativeForecasts([p.directory]);
  assert.equal(evaluation.scheduleOnlyDescriptive.distinctGames, 0);
  assert.equal(evaluation.groups.quarantined.schedule_conflict.scored, false);
});
