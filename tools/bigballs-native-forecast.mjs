import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBigBallsResearch, contract as researchContract } from './bigballs-prospective-research.mjs';
import { check, count, digest, fingerprint, fixture, fixturePath, isDatasetKind, maxAge, readArtifact, recent, reference, subjectRows,
  targetEvidence, utc } from './bigballs-native-evidence.mjs';
import { summarizeMarket } from '../chronological-evaluation-metrics.mjs';
import { scoreProbability, summarizeProbabilityStratum } from '../probability-evaluation-metrics.mjs';

export const contract = 'bigballs:nba:native-statistical-forecast:v1';
export const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const base = { PTS: 'points', REB: 'rebounds', AST: 'assists', '3PT': 'three_pointers_made' };
const timingCategories = ['schedule_only', 'provider_nonstarted_after_preservation', 'independent_pre_tipoff', 'quarantined'];
const thresholds = { minPairs: 20, minGroupPairs: 20, minPlayers: 2, minTeams: 2 };

function privateDirectory(directory) {
  const path = realpathSync(directory);
  for (let cursor = path; ; cursor = dirname(cursor)) {
    check(!existsSync(join(cursor, '.git')), 'Private forecast artifacts must stay outside Git');
    if (dirname(cursor) === cursor) break;
  }
  return path;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function write(directory, filename, value) {
  const envelope = { value, sha256: fingerprint(value) };
  const handle = openSync(join(directory, filename), 'wx', 0o600);
  try {
    writeFileSync(handle, JSON.stringify(envelope) + '\n');
    fsyncSync(handle);
  } finally { closeSync(handle); }
  return envelope;
}

function read(directory, filename, kind) {
  const envelope = readJson(join(directory, filename));
  check(envelope?.value?.contract === contract && envelope.value.kind === kind && isDatasetKind(envelope.value.datasetKind) &&
    envelope.sha256 === fingerprint(envelope.value), 'Invalid or edited ' + kind + ' artifact');
  return envelope;
}

export function verifyHistoryAcquisition(sources, acquisition, datasetKind) {
  check(Array.isArray(acquisition) && acquisition.length === sources.length,
    'Missing or incomplete historical acquisition classification');
  const identity = item => JSON.stringify([item.requestUrl, item.rawSha256, item.retrievedAtUtc]);
  const byIdentity = new Map(acquisition.map(item => [identity(item), item]));
  check(byIdentity.size === sources.length, 'Duplicate historical acquisition provenance');
  return sources.map(source => {
    const item = byIdentity.get(identity(source));
    check(item?.datasetKind === datasetKind && reference(item.acquisitionRef),
      'Conflicting historical dataset classification or acquisition provenance');
    return { ...source, datasetKind, acquisitionRef: item.acquisitionRef };
  });
}

export function freezeNativeForecast(request, directory) {
  const startedAt = Date.now();
  const path = privateDirectory(directory);
  check(request?.contract === contract &&
    !existsSync(join(path, 'forecast.json')) && !existsSync(join(path, 'seal.json')),
  'Invalid request or existing frozen forecast');
  const value = buildNativeForecast(request, { startedAt });
  const forecast = write(path, 'forecast.json', value);
  const preservedAt = Date.now();
  check(preservedAt >= value.generatedAt && preservedAt < value.deadline, 'Forecast write missed deadline; artifact is unsealed');
  const seal = write(path, 'seal.json', { contract, kind: 'seal', datasetKind: value.datasetKind, forecastSha256: forecast.sha256, preservedAt });
  return { forecast, seal };
}

export function buildNativeForecast(request, { now = Date.now, startedAt = now(), read = readArtifact,
  buildResearch = buildBigBallsResearch } = {}) {
  const { datasetKind } = request;
  check(request?.contract === contract && isDatasetKind(datasetKind), 'Explicit forecast dataset classification is required');
  const cutoff = utc(request.cutoffUtc);
  check(cutoff <= startedAt, 'Forecast cutoff is in the future');
  const { target, receipts, deadline, policy } = targetEvidence(request, startedAt, cutoff, read);
  const research = buildResearch({ contract: researchContract, cutoffUtc: request.cutoffUtc,
    subjectKey: target.namespaced.player.key, rawEvidence: request.rawHistory, syntheticLines: request.syntheticLines });
  check(research.seasonStartingYear === target.seasonStartingYear &&
    research.provenance.appearances.every(row => row.match.nativeId !== target.matchId &&
      row.chronology.nbaLocalGameDate < target.gameDate), 'Historical and target chronology conflict');
  check(research.eligibility.admittedAppearances >= 20, 'Full admitted last-20 baseline required for this pilot');
  const historySources = verifyHistoryAcquisition(research.provenance.sources, request.historyAcquisition, datasetKind);
  const generatedAt = now();
  check(generatedAt >= startedAt && generatedAt < deadline, 'Forecast generation missed its pregame deadline');
  const baselines = Object.fromEntries(markets.map(market => [market, {
    last5: research.features.windows.last5.markets[market].mean,
    last20: research.features.windows.last20.markets[market].mean
  }]));
  return { contract, kind: 'forecast', datasetKind, cutoff, generatedAt, deadline,
    target, receipts, evidencePolicy: policy, participationCondition: 'conditional_on_playing', historicalProvenance: { ...research.provenance, sources: historySources }, features: research.features,
    projection: research.projection, baselines, syntheticProbabilities: research.probabilityDemonstrations,
    timing: 'schedule_only', qualificationLimit: 'provider_schedule_and_locally_observed_evidence',
    purpose: 'experimental_statistical_evaluation_only' };
}

function frozen(directory) {
  const forecast = read(directory, 'forecast.json', 'forecast');
  const seal = read(directory, 'seal.json', 'seal');
  check(seal.value.datasetKind === forecast.value.datasetKind && seal.value.forecastSha256 === forecast.sha256 && seal.value.preservedAt >= forecast.value.generatedAt &&
    seal.value.preservedAt < forecast.value.deadline, 'Invalid forecast seal');
  return { forecast, seal };
}

function journal(directory, kind, forecast) {
  const files = readdirSync(directory).filter(name => name.startsWith(kind + '-') && name.endsWith('.json')).sort();
  let previous = null;
  let previousObservedAt = -1;
  return files.map((name, index) => {
    check(name === revisionFile(kind, index + 1), 'Invalid revision sequence');
    const entry = read(directory, name, kind);
    check(entry.value.datasetKind === forecast.value.datasetKind && entry.value.forecastSha256 === forecast.sha256 && entry.value.previousSha256 === previous &&
      entry.value.revision === index + 1 && count(entry.value.evidenceObservedAt) &&
      entry.value.evidenceObservedAt >= previousObservedAt, 'Invalid revision chain');
    previous = entry.sha256;
    previousObservedAt = entry.value.evidenceObservedAt;
    return entry;
  });
}

function revisionFile(kind, revision) {
  return kind + '-' + String(revision).padStart(6, '0') + '.json';
}

function append(directory, kind, forecast, entries, value) {
  const previous = entries.at(-1);
  check(!previous || value.evidenceObservedAt >= previous.value.evidenceObservedAt, 'Out-of-order evidence revision');
  const revision = entries.length + 1;
  return write(directory, revisionFile(kind, revision), { contract, kind, datasetKind: forecast.value.datasetKind, revision, forecastSha256: forecast.sha256,
    previousSha256: previous?.sha256 ?? null, ...value });
}

// Timing claims must come from a separately reviewed, hash-pinned packet, not an ordinary receipt or cache stamp.
function timingReview(input, target, now, trustedReviewSha256, datasetKind) {
  const bytes = readFileSync(input.reviewFile);
  check(typeof trustedReviewSha256 === 'string' && digest(bytes) === trustedReviewSha256, 'Timing review pin mismatch');
  const claim = JSON.parse(bytes.toString('utf8'));
  check(claim.contract === contract && claim.datasetKind === datasetKind && reference(claim.acquisitionRef) && reference(claim.reviewRef) && reference(claim.sourceRef) &&
    claim.matchId === target.matchId && claim.homeTeamId === target.homeTeamId &&
    claim.awayTeamId === target.awayTeamId && claim.scheduledStartAt === target.scheduledStartAt &&
    count(claim.observedAt) && count(claim.reviewedAt) && claim.observedAt <= claim.reviewedAt && claim.reviewedAt <= now &&
    digest(readFileSync(input.originalFile)) === claim.rawSha256, 'Invalid timing review or original artifact');
  return claim;
}

export function recordNativeTiming(input, directory, trustedReviewSha256) {
  const path = privateDirectory(directory);
  const { forecast, seal } = frozen(path);
  const { target, datasetKind } = forecast.value;
  check(input?.datasetKind === datasetKind, 'Missing or conflicting operation dataset classification');
  const now = Date.now();
  const event = readArtifact(input.lifecycle, fixturePath(target), now, datasetKind);
  const state = fixture(event, target);
  check(event.receipt.observedAt >= seal.value.preservedAt, 'Timing observation predates preservation');
  const entries = journal(path, 'timing', forecast);
  let category = state.conflicting ? 'quarantined' : 'schedule_only';
  let actualTipOffAt = null;
  let claim = null;
  if (input.review) {
    claim = timingReview(input.review, target, now, trustedReviewSha256, datasetKind);
    if (claim.kind === 'provider_nonstarted') {
      recent(event, event.receipt.observedAt);
      check(claim.rawSha256 === event.receipt.rawSha256 && claim.sourceRef === event.receipt.sourceRef &&
        claim.acquisitionRef === event.receipt.acquisitionRef &&
        claim.observedAt === event.receipt.observedAt && state.status === 'scheduled' && !state.conflicting &&
        count(claim.effectiveAt) && claim.effectiveAt >= seal.value.preservedAt &&
        claim.effectiveAt <= claim.observedAt && claim.observedAt - claim.effectiveAt < maxAge &&
        claim.effectiveAt < target.scheduledStartAt,
      'Provider non-started evidence is unsupported');
      category = 'provider_nonstarted_after_preservation';
    } else {
      check(claim.kind === 'independent_actual_tipoff' && count(claim.actualTipOffAt) &&
        claim.rawSha256 !== event.receipt.rawSha256 && claim.sourceRef !== event.receipt.sourceRef &&
        claim.actualTipOffAt <= claim.observedAt, 'Independent actual tip-off evidence is unsupported');
      actualTipOffAt = claim.actualTipOffAt;
      if (state.conflicting || actualTipOffAt <= seal.value.preservedAt) category = 'quarantined';
      else category = 'independent_pre_tipoff';
    }
  }
  const contradictory = contradictoryTiming([...entries.map(entry => entry.value), { actualTipOffAt, claim }]);
  if (contradictory) category = 'quarantined';
  const value = { category, actualTipOffAt, receipt: event.receipt, claim,
    ...(contradictory ? { quarantineReason: 'actual_tipoff_at_or_before_nonstarted_evidence' } : {}),
    ...(input.review ? { reviewSha256: trustedReviewSha256 } : {}),
    evidenceObservedAt: Math.max(event.receipt.observedAt, claim?.observedAt ?? 0) };
  const latest = entries.at(-1)?.value;
  if (latest && fingerprint(value.receipt) === fingerprint(latest.receipt) &&
    fingerprint(claim) === fingerprint(latest.claim)) return entries.at(-1);
  return append(path, 'timing', forecast, entries, value);
}

export function resultFromBox(box, target) {
  const rows = subjectRows(box.payload, target);
  const { data, meta } = box.payload;
  const total = data.home.length + data.away.length;
  if (meta?.box_available !== true || total === 0 || meta.players_returned !== total ||
      meta.players_unassigned !== 0) return { status: 'incomplete_box' };
  if (rows.length === 0) return { status: 'missing_player' };
  if (rows.length !== 1 || rows[0].side !== target.side ||
      (rows[0].row.team_id != null && rows[0].row.team_id !== target.teamId)) return { status: 'identity_conflict' };
  const row = rows[0].row;
  const { minutes, seconds_played: seconds } = row;
  const fields = Object.fromEntries(Object.entries(base).map(([market, field]) => [market, row[field]]));
  if (row.did_not_play === true) {
    const noProduction = [minutes, seconds, ...Object.values(fields)].every(value => value == null || value === 0);
    return { status: noProduction ? 'explicit_dnp' : 'participation_conflict', originalPlayerRow: row };
  }
  if (!count(minutes) || minutes > 60 || (seconds != null &&
      (!count(seconds) || seconds > 3600 || Math.floor((seconds + 30) / 60) !== minutes)) ||
      (seconds ?? minutes) <= 0) return { status: 'unresolved_participation', originalPlayerRow: row };
  if (!Object.values(fields).every(count)) return { status: 'incomplete_statistics', originalPlayerRow: row };
  const { PTS, REB, AST } = fields;
  const actuals = { ...fields, PR: PTS + REB, PA: PTS + AST, RA: REB + AST, PRA: PTS + REB + AST };
  if (!Object.values(actuals).every(count)) return { status: 'incomplete_statistics', originalPlayerRow: row };
  return { status: 'played', actuals, originalPlayerRow: row,
    minutes: { wholeMinutes: minutes, exactSeconds: seconds ?? null,
      precision: seconds == null ? 'whole_minutes' : 'exact_seconds' } };
}

export function reconcileNativeResult(input, directory) {
  const path = privateDirectory(directory);
  const { forecast, seal } = frozen(path);
  const { target, datasetKind } = forecast.value;
  check(input?.datasetKind === datasetKind, 'Missing or conflicting operation dataset classification');
  const now = Date.now();
  const event = readArtifact(input.lifecycle, fixturePath(target), now, datasetKind);
  const state = fixture(event, target);
  check(event.receipt.observedAt > seal.value.preservedAt, 'Result lifecycle predates the freeze');
  const entries = journal(path, 'result', forecast);
  const revertedFinal = state.status !== 'finished' && entries.some(row => row.value.lifecycleStatus === 'finished');
  let result = { status: state.conflicting || revertedFinal ? 'schedule_conflict' : 'not_finished', boxReceipt: null };
  if (!state.conflicting && state.status === 'finished') {
    check(event.receipt.observedAt >= target.scheduledStartAt, 'Finished observation precedes scheduled start');
    if (input.box) {
      const box = readArtifact(input.box, '/v1/nba/games/' + target.matchId + '/box', now, datasetKind);
      check(box.receipt.observedAt >= event.receipt.observedAt, 'Box observation precedes Final evidence');
      result = { ...resultFromBox(box, target), boxReceipt: box.receipt, providerBoxMetadata: box.payload.meta ?? null };
    } else result = { status: 'missing_box', boxReceipt: null };
  }
  const latest = entries.at(-1);
  if (latest?.value.status === result.status && (result.boxReceipt
    ? latest.value.boxReceipt?.rawSha256 === result.boxReceipt.rawSha256
    : latest.value.lifecycleReceipt.rawSha256 === event.receipt.rawSha256)) return latest;
  return append(path, 'result', forecast, entries, { ...result, lifecycleStatus: state.status,
    lifecycleReceipt: event.receipt, evidenceObservedAt: result.boxReceipt?.observedAt ?? event.receipt.observedAt });
}

function contradictoryTiming(entries) {
  const starts = entries.filter(row => row.actualTipOffAt !== null);
  const nonstarted = entries.filter(row => row.claim?.kind === 'provider_nonstarted');
  return starts.some(start => nonstarted.some(row => start.actualTipOffAt <= row.claim.effectiveAt));
}

function observation(directory) {
  const { forecast } = frozen(directory);
  const results = journal(directory, 'result', forecast).map(row => row.value);
  const timing = journal(directory, 'timing', forecast).map(row => row.value);
  const isQuarantined = results.some(row => row.status === 'schedule_conflict') ||
    timing.some(row => row.category === 'quarantined') || contradictoryTiming(timing) ||
    new Set(timing.filter(row => row.actualTipOffAt !== null).map(row => row.actualTipOffAt)).size > 1;
  const qualification = isQuarantined ? 'quarantined' :
    [...timing].sort((a, b) => timingCategories.indexOf(b.category) - timingCategories.indexOf(a.category))[0]?.category ?? 'schedule_only';
  return { forecast: forecast.value, result: results.at(-1) ?? { status: 'pending_result' }, qualification };
}

export function evaluateNativeForecasts(directories) {
  check(Array.isArray(directories) && directories.length > 0, 'Expected frozen forecast directories');
  return evaluateNativeObservations(directories.map(directory => observation(privateDirectory(directory))));
}

// Read-only import verifies the original envelope, seal and journal hashes.
export function readNativeReplay(directory) {
  const path = privateDirectory(directory);
  return { ...frozen(path), observation: observation(path),
    results: journal(path, 'result', frozen(path).forecast) };
}

export function evaluateNativeObservations(rows) {
  check(Array.isArray(rows) && rows.length > 0, 'Expected native observations');
  const datasetKind = rows[0].forecast.datasetKind;
  check(rows.every(row => row.forecast.datasetKind === datasetKind), 'Mixed forecast dataset classifications');
  const keys = new Set(rows.map(({ forecast }) => forecast.target.matchId + ':' + forecast.target.playerId));
  check(keys.size === rows.length, 'Duplicate forecast for one match and player');
  const groups = {};
  for (const timing of timingCategories) {
    const matching = rows.filter(row => row.qualification === timing);
    const byStatus = {};
    for (const status of new Set(matching.map(row => row.result.status))) {
      const group = matching.filter(row => row.result.status === status);
      const scored = status === 'played' && ['provider_nonstarted_after_preservation', 'independent_pre_tipoff'].includes(timing);
      byStatus[status] = { observations: group.length, distinctGames: new Set(group.map(row => row.forecast.target.matchId)).size,
        scored, markets: Object.fromEntries(markets.map(market => [market, evaluateMarket(group, market, scored)])) };
    }
    groups[timing] = byStatus;
  }
  const descriptive = rows.filter(row => row.qualification === 'schedule_only' &&
    row.forecast.evidencePolicy?.id === 'evening-research:v1');
  const byEvidenceStatus = {};
  for (const status of new Set(descriptive.map(row => row.result.status))) {
    const group = descriptive.filter(row => row.result.status === status);
    byEvidenceStatus[status] = { observations: group.length,
      distinctGames: new Set(group.map(row => row.forecast.target.matchId)).size,
      markets: Object.fromEntries(markets.map(market => [market, evaluateMarket(group, market, status === 'played')])) };
  }
  const scheduleOnlyDescriptive = {
    interpretation: 'timing_unverified_descriptive_only',
    distinctGames: new Set(descriptive.map(row => row.forecast.target.matchId)).size,
    byEvidenceStatus
  };
  return { contract, kind: 'evaluation', datasetKind, distinctGames: new Set(rows.map(row => row.forecast.target.matchId)).size,
    subjects: rows.length, interpretation: 'experimental_out_of_sample_statistics_only', groups, scheduleOnlyDescriptive };
}

function evaluateMarket(group, market, scored) {
  const points = [];
  const probability = { half_point: [], integer: [] };
  const errors = [];
  for (const { forecast, result } of group) {
    const source = forecast.target;
    const target = { athleteId: source.namespaced.player.key, eventId: source.namespaced.match.key,
      teamId: 'bigballs:nba:team:' + source.teamId };
    const value = scored ? result.actuals[market] : null;
    const actual = { value, status: scored ? 'eligible' : result.status === 'played' ? 'timing_unqualified' : result.status };
    const model = forecast.projection.markets[market];
    const predictions = { M0: { value: forecast.baselines[market].last20, reasons: [] },
      M1: { value: forecast.baselines[market].last5, reasons: [] }, M3: { value: model.projection, reasons: model.reasons } };
    points.push({ target, actual, forecasts: predictions });
    if (scored) errors.push({ target, byModel: Object.fromEntries(Object.entries(predictions).map(([id, prediction]) => {
      if (prediction.value === null) return [id, null];
      const signed = prediction.value - value;
      return [id, { signed, absolute: Math.abs(signed), squared: signed ** 2 }];
    })) });
    const demo = forecast.syntheticProbabilities.markets[market];
    if (!demo) continue;
    const line = demo.line.value;
    const type = Number.isInteger(line) ? 'integer' : 'half_point';
    const category = !scored ? null : value > line ? 'over' : value < line ? 'under' : 'push';
    probability[type].push({ target, observationId: target.eventId + ':' + target.athleteId,
      lineStatus: 'eligible', actual: { ...actual, category }, forecasts: demo.models,
      scores: Object.fromEntries(Object.entries(demo.models).map(([id, model]) =>
        [id, category && model.probabilities ? scoreProbability(model.probabilities, category, type) : null])) });
  }
  return { point: summarizeMarket(points, ['M0', 'M1', 'M3'], thresholds), errors,
    probability: Object.fromEntries(Object.entries(probability).map(([type, rows]) =>
      [type, summarizeProbabilityStratum(rows, ['P0', 'P1', 'P2'], thresholds, type)])) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, input, directory, trustedReviewSha256, ...extra] = process.argv.slice(2);
    check(['freeze', 'timing', 'reconcile', 'evaluate'].includes(action) && input &&
      (action === 'evaluate' ? !directory : directory) && (action === 'timing' || !trustedReviewSha256) && extra.length === 0,
    'Usage: node tools/bigballs-native-forecast.mjs freeze|timing|reconcile INPUT_JSON PRIVATE_DIRECTORY, or evaluate DIRECTORY_LIST_JSON');
    const data = readJson(input);
    if (action === 'evaluate') console.log(JSON.stringify(evaluateNativeForecasts(data), null, 2));
    else {
      const operation = { freeze: freezeNativeForecast, timing: recordNativeTiming, reconcile: reconcileNativeResult }[action];
      const result = operation(data, directory, trustedReviewSha256);
      console.log(JSON.stringify({ kind: action, sha256: result.sha256 ?? result.forecast.sha256,
        status: result.value?.status ?? result.value?.category ?? 'sealed' }));
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
