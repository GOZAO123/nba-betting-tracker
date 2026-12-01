import { createHash } from 'node:crypto';
import { closeSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { coverageStatus } from '../chronological-evaluation.mjs';
import { prospectiveTraining } from './prospective-history.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { estimateMarketProbabilities } from '../market-probabilities.mjs';
import { readProspectiveCollectorObservation } from './offline-evidence-bridge.mjs';

const MINUTE = 60000;
const PREGAME_FRESHNESS_MS = 5 * MINUTE;
const SCHEDULE_BUFFER_MS = 5 * MINUTE;
const MAX_INPUT_BYTES = 8 << 20;
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const ref = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fingerprint = value => ({ record: value, sha256: digest(value) });

function readJson(file) {
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_INPUT_BYTES) throw new RangeError('Invalid local JSON file size.');
    const bytes = readFileSync(fd);
    if (bytes.length !== stat.size) throw new Error('Local JSON changed during read.');
    return JSON.parse(bytes.toString('utf8'));
  } finally { closeSync(fd); }
}

function writeExclusive(file, value) {
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  if (bytes.length > MAX_INPUT_BYTES) throw new RangeError('Local artifact exceeds the reconciliation size limit.');
  const fd = openSync(file, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function trustedClock(synthetic, syntheticClock) {
  if (syntheticClock !== undefined && (!synthetic || typeof syntheticClock !== 'function')) {
    throw new TypeError('An injected clock is only available for synthetic tests.');
  }
  return () => {
    const now = syntheticClock === undefined ? Date.now() : syntheticClock();
    if (!time(now)) throw new Error('Invalid local clock reading.');
    return now;
  };
}

function timingDeadline(scheduledStartAt, observedAt) {
  return Math.min(scheduledStartAt - SCHEDULE_BUFFER_MS, observedAt + PREGAME_FRESHNESS_MS);
}

function checkPregameTime(now, scheduledStartAt, observedAt) {
  if (now >= scheduledStartAt - SCHEDULE_BUFFER_MS) throw new Error('Scheduled pregame deadline reached.');
  if (now >= observedAt + PREGAME_FRESHNESS_MS) throw new Error('Pregame status evidence is stale.');
}

function verifyRequest(request, observation, pregame) {
  if (!record(request) || request.schemaVersion !== 1 || !['synthetic', 'historical'].includes(request.datasetKind) ||
      !record(request.target) || !Array.isArray(request.history)) throw new TypeError('Expected version 1 prospective request.');
  if ((request.datasetKind === 'synthetic') !== observation.synthetic) throw new Error('Export and request dataset kinds do not match.');
  if (request.evidenceMode !== 'strict_point_in_time') throw new Error('Prospective forecasts require strict point-in-time history.');
  const { target, cutoff } = request;
  const keys = ['eventId', 'athleteId', 'teamId', 'opponentId', 'scheduledStartAt'];
  if (keys.some(key => target[key] !== observation[key])) throw new Error('Target identity or scheduled start contradicts the collector evidence.');
  if (target.phase !== 'regular' || observation.espnSeasonType !== 2 ||
      !Number.isInteger(target.season) || target.season < 1947 || target.season > 9999 || !ref(target.seasonSourceRef)) {
    throw new Error('Explicit regular-season target context and source are required.');
  }
  if ('actualStartAt' in target && target.actualStartAt !== null) throw new Error('Actual start belongs in later reconciliation.');
  if (!time(cutoff) || !time(observation.captureAt) || observation.captureAt >= cutoff) {
    throw new Error('Original capture must strictly precede the prediction cutoff.');
  }
  if (pregame.status !== 'pre' || !time(pregame.observedAt) ||
      pregame.observedAt > observation.captureAt || pregame.observedAt >= cutoff) {
    throw new Error('Verified pregame status evidence is missing or inconsistent.');
  }
  return {
    ...Object.fromEntries(keys.map(key => [key, target[key]])),
    phase: target.phase, season: target.season, seasonSourceRef: target.seasonSourceRef, actualStartAt: null
  };
}

export function preserveProspectiveForecast({ exportFile, request, outDirectory, syntheticClock }) {
  const source = readProspectiveCollectorObservation({ exportFile, observationDigest: request?.observationDigest });
  const { observation, pregame } = source;
  const now = trustedClock(observation.synthetic, syntheticClock);
  const target = verifyRequest(request, observation, pregame);
  const startedAt = now();
  checkPregameTime(startedAt, target.scheduledStartAt, pregame.observedAt);
  if (request.cutoff > startedAt) throw new Error('Prediction cutoff is later than the local generation clock.');
  const training = prospectiveTraining({ ...target, cutoff: request.cutoff }, request.history, request.datasetKind);
  const archiveCoverage = coverageStatus(request.archiveCoverage, training.appearances.slice(-20));
  const boundDiagnostics = training.audit.adapterQuality.completionBound;
  if (archiveCoverage.status === 'complete_verified' &&
      (boundDiagnostics?.ambiguousEventIds.length || boundDiagnostics?.conflictingEventIds.length)) {
    archiveCoverage.status = 'known_incomplete';
  }
  const profile = training.profileForLines({ [observation.market]: observation.line });
  const projection = projectPlayerMarkets(profile);
  const probability = estimateMarketProbabilities({
    profile, projection, lines: { [observation.market]: {
      value: observation.line, kind: observation.synthetic ? 'synthetic_research' : 'observed_bookmaker'
    } }
  });
  const generatedAt = now();
  if (generatedAt < startedAt) throw new Error('Local clock moved backward during generation.');
  checkPregameTime(generatedAt, target.scheduledStartAt, pregame.observedAt);
  const forecast = fingerprint({
    schemaVersion: 1, kind: 'local_prospective_forecast', datasetKind: request.datasetKind,
    evidenceMode: 'strict_point_in_time', prospectiveStatus: 'pending_actual_start_confirmation', target,
    timing: {
      cutoff: request.cutoff, generatedAt, deadline: timingDeadline(target.scheduledStartAt, pregame.observedAt),
      clock: syntheticClock === undefined ? 'local_system_clock' : 'synthetic_fixture_clock',
      pregame
    },
    collector: { verifierSourceCommit: source.verifierSourceCommit, exportFileSha256: source.exportFileSha256, observation },
    history: {
      featureSchemaVersion: profile.schemaVersion, admittedEventIds: probability.admittedEventIds,
      admittedEvidence: probability.trainingEvidence, sourceProvenance: training.audit.provenance,
      recentEventIds: projection.featureCoverage.recentEventIds, precedingEventIds: projection.featureCoverage.precedingEventIds,
      archiveCoverage,
      diagnostics: training.audit.adapterQuality
    },
    models: {
      projectionVersion: projection.modelVersion, projectionConfiguration: projection.configuration,
      probabilitySchemaVersion: probability.schemaVersion, probabilityModels: probability.probabilityModels
    },
    pointProjection: projection.markets[observation.market],
    marketProbabilities: probability.markets[observation.market],
    validatedBettingRecommendations: 0
  });
  const directory = resolve(outDirectory);
  mkdirSync(directory, { mode: 0o700 });
  writeExclusive(join(directory, 'forecast.json'), forecast);
  // Stamp only after the frozen forecast file has been flushed and closed.
  const preservedAt = now();
  if (preservedAt < generatedAt) throw new Error('Local clock moved backward during preservation.');
  checkPregameTime(preservedAt, target.scheduledStartAt, pregame.observedAt);
  const publication = fingerprint({
    schemaVersion: 1, kind: 'local_forecast_publication', forecastSha256: forecast.sha256,
    preservedAt, method: 'exclusive_file_fsync_then_local_clock'
  });
  writeExclusive(join(directory, 'publication.json'), publication);
  return { forecast, publication };
}

function verifiedEnvelope(value, kind) {
  if (!record(value) || !record(value.record) || value.record.schemaVersion !== 1 ||
      value.record.kind !== kind || value.sha256 !== digest(value.record)) {
    throw new Error('Invalid frozen record fingerprint or schema.');
  }
  return value.record;
}

function readFrozen(directory) {
  const envelope = readJson(join(directory, 'forecast.json'));
  const forecast = verifiedEnvelope(envelope, 'local_prospective_forecast');
  const publication = verifiedEnvelope(readJson(join(directory, 'publication.json')), 'local_forecast_publication');
  const { target, timing, collector } = forecast;
  const { preservedAt } = publication;
  if (publication.forecastSha256 !== envelope.sha256 || publication.method !== 'exclusive_file_fsync_then_local_clock' ||
      forecast.prospectiveStatus !== 'pending_actual_start_confirmation' || forecast.evidenceMode !== 'strict_point_in_time' ||
      !['synthetic', 'historical'].includes(forecast.datasetKind) ||
      collector?.observation?.synthetic !== (forecast.datasetKind === 'synthetic') ||
      target?.actualStartAt !== null || !time(target?.scheduledStartAt) ||
      ![timing?.cutoff, timing?.generatedAt, timing?.pregame?.observedAt, preservedAt, collector?.observation?.captureAt].every(time) ||
      timing.pregame.status !== 'pre' || timing.pregame.observedAt > collector.observation.captureAt ||
      collector.observation.captureAt >= timing.cutoff || timing.cutoff > timing.generatedAt || timing.generatedAt > preservedAt ||
      timing.deadline !== timingDeadline(target.scheduledStartAt, timing.pregame.observedAt) || preservedAt >= timing.deadline) {
    throw new Error('Invalid forecast publication timeline.');
  }
  return { envelope, forecast, publication };
}

function reconcileStatus(target, evidence, timing, preservedAt, checkedAt) {
  if (!evidence || evidence.status === 'unknown') return 'actual_start_unavailable';
  if (!record(evidence) || evidence.schemaVersion !== 1 ||
      ['eventId', 'athleteId', 'teamId', 'opponentId', 'season', 'phase'].some(key => target[key] !== evidence[key])) {
    return 'contradictory_actual_start_identity';
  }
  if (!ref(evidence.sourceRef) || !time(evidence.observedAt) || evidence.observedAt > checkedAt) return 'actual_start_provenance_unavailable';
  if (evidence.status === 'postponed') return 'postponed';
  if (evidence.status === 'rescheduled' ||
      (time(evidence.scheduledStartAt) && evidence.scheduledStartAt !== target.scheduledStartAt)) return 'rescheduled';
  if (evidence.status !== 'started' || !time(evidence.actualStartAt) || !time(evidence.scheduledStartAt)) {
    return 'actual_start_unavailable';
  }
  if (evidence.actualStartAt > evidence.observedAt) return 'actual_start_provenance_unavailable';
  if (evidence.actualStartAt <= timing.generatedAt || evidence.actualStartAt <= preservedAt) return 'invalidated_early_actual_start';
  return 'actual_start_confirmed';
}

export function reconcileProspectiveForecast({ forecastDirectory, actualEvidence, confirmationFile, syntheticClock }) {
  const { envelope, forecast, publication } = readFrozen(resolve(forecastDirectory));
  const checkedAt = trustedClock(forecast.datasetKind === 'synthetic', syntheticClock)();
  if (checkedAt < publication.preservedAt) throw new Error('Local reconciliation clock precedes preservation.');
  const status = reconcileStatus(forecast.target, actualEvidence, forecast.timing, publication.preservedAt, checkedAt);
  const confirmation = fingerprint({
    schemaVersion: 1, kind: 'local_actual_start_confirmation', forecastSha256: envelope.sha256,
    publicationSha256: digest(publication), datasetKind: forecast.datasetKind,
    status, prospectiveTimingConfirmed: status === 'actual_start_confirmed',
    checkedAt, actualEvidence: actualEvidence ?? null, validatedBettingRecommendations: 0
  });
  writeExclusive(resolve(confirmationFile), confirmation);
  return confirmation;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , action, input, context, output] = process.argv;
  try {
    if (!input || !context || !output || !['freeze', 'reconcile'].includes(action)) {
      throw new Error('Usage: prospective-forecast.mjs freeze export.json request.json new-directory | reconcile forecast-directory actual-evidence.json new-confirmation.json');
    }
    const result = action === 'freeze'
      ? preserveProspectiveForecast({ exportFile: input, request: readJson(context), outDirectory: output })
      : reconcileProspectiveForecast({ forecastDirectory: input, actualEvidence: readJson(context), confirmationFile: output });
    console.log(JSON.stringify(action === 'freeze' ? result.forecast.sha256 : result.record.status));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
