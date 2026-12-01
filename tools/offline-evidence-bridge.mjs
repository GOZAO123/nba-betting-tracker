import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rankResearchCandidates } from '../research-candidate-ranking.mjs';
import { MAX_OBSERVATIONS, MAX_REPORT_BYTES, validateResearchReport } from '../research-center-report.mjs';

export const COLLECTOR_SOURCE_COMMIT = 'cee5dab880d070b9df2c00c4acd57474f654108b';
const VERIFIER_FILES = [
  'evidence.cjs', 'evidence-semantics.cjs', 'format.cjs', 'selection.cjs', 'transport.cjs',
  'source-acquisition.cjs', 'operational-intake.cjs', 'persistent-isolation.cjs', 'bootstrap.cjs',
  'reviewed/espn-scoreboard.cjs', 'reviewed/offline-fixture-team-evidence.js', 'reviewed/league-market-audit.js',
  'reviewed/provider-player-quote-snapshot.js', 'reviewed/offer-player-crosswalk.js'
];
const MAX_EXPORT_BYTES = 96 << 20;
const MAX_CONTEXT_BYTES = 8 << 20;
const MARKETS = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const ATTRIBUTION = 'OddsPapi-reported Betano PT observation';
const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const id = value => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value);
const time = value => Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000;
const reference = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 512;
const targetKey = (eventId, athleteId) => eventId + ':' + athleteId;

function withPinnedVerifier(repository, run) {
  // Extract the exact read-only verifier dependency graph. No collector installation is loaded.
  const tempRoot = resolve(tmpdir());
  const scratch = mkdtempSync(join(tempRoot, 'nba-evidence-verifier-'));
  try {
    writeFileSync(join(scratch, 'package.json'), '{"type":"commonjs"}', { flag: 'wx' });
    for (const name of VERIFIER_FILES) {
      const bytes = execFileSync('git', ['-C', repository, 'cat-file', 'blob',
        COLLECTOR_SOURCE_COMMIT + ':local-collector/' + name], { stdio: ['ignore', 'pipe', 'pipe'] });
      const file = join(scratch, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes, { flag: 'wx' });
    }
    const require = createRequire(join(scratch, 'evidence.cjs'));
    return run(require('./evidence.cjs').verifyFile, require('./format.cjs'));
  } finally {
    if (/^nba-evidence-verifier-[A-Za-z0-9]+$/.test(relative(tempRoot, scratch))) {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
}

function collectTargets(context) {
  if (!record(context) || context.schemaVersion !== 1 || !['synthetic', 'historical'].includes(context.datasetKind) ||
      !['strict_point_in_time', 'retrospective_chronological'].includes(context.evidenceMode) ||
      !time(context.reportCutoff) || !record(context.historyByAthlete) ||
      Object.entries(context.historyByAthlete).some(([athleteId, rows]) => !id(athleteId) || !Array.isArray(rows)) ||
      !Array.isArray(context.targets) || context.targets.length > MAX_OBSERVATIONS) {
    throw new TypeError('Expected version 1 bridge context, evidence mode, targets and athlete-scoped history.');
  }
  const targets = new Map();
  for (const target of context.targets) {
    if (!id(target?.eventId) || !id(target.athleteId)) throw new TypeError('Expected exact ESPN target IDs.');
    const key = targetKey(target.eventId, target.athleteId);
    if (targets.has(key)) throw new TypeError('Duplicate target context.');
    targets.set(key, target);
  }
  return targets;
}

function observationAudit(entry, bundle) {
  const { body, digest } = entry.observation;
  const { scope, quote, bound, playerReceipt } = body;
  return {
    observationId: 'obs-' + digest,
    operationId: entry.operation.id, exportDigest: bundle.digest, observationDigest: digest,
    synthetic: body.synthetic, attribution: body.synthetic ? null : ATTRIBUTION, bookmakerVerification: 'UNVERIFIED',
    eventId: scope.eventId, athleteId: scope.espnAthleteId, teamId: scope.playerTeam,
    opponentId: scope.espnTeams.find(team => team !== scope.playerTeam),
    scheduledStartAt: scope.start, originalScheduledStart: quote.startTime,
    captureAt: Date.parse(body.capturedAt), originalCaptureTimestamp: body.capturedAt,
    espnSeasonType: bound.event.season.type, marketId: scope.marketId, market: scope.family,
    line: quote.line, side: scope.side, selectedPrice: quote.outcomes[scope.side].price,
    outcomes: structuredClone(quote.outcomes), selectedOutcomeId: body.outcomeId, lexical: { ...body.lexical },
    sourceReferences: { quote: quote.sourceReference, fixture: bound.fixture.reference,
      roster: playerReceipt.record.espn.reference },
    digests: { ...body.sources, quote: quote.digest, fixture: bound.fixture.digest,
      mapping: scope.mappingRevision, playerReceipt: scope.playerReceiptDigest }
  };
}

function candidateFor(audit, target, context) {
  if (!MARKETS.includes(audit.market)) return { reason: 'unsupported_market_mapping' };
  if (audit.espnSeasonType !== 2) return { reason: 'unsupported_collector_competition_phase' };
  if (!target || !time(target.actualStartAt) || !reference(target.sourceRef)) {
    return { reason: 'actual_start_evidence_unavailable' };
  }
  if (target.teamId !== audit.teamId || target.opponentId !== audit.opponentId || target.phase !== 'regular') {
    return { reason: 'contradictory_target_identity' };
  }
  if (!Number.isInteger(target.season) || target.season < 1947 || target.season > 9999) {
    return { reason: 'explicit_season_unavailable' };
  }
  const { actualStartAt, cutoff } = target;
  if (!time(cutoff) || cutoff > context.reportCutoff || cutoff >= actualStartAt || cutoff >= audit.scheduledStartAt) {
    return { reason: 'invalid_prediction_cutoff' };
  }
  if (!time(audit.captureAt) || audit.captureAt >= cutoff) return { reason: 'capture_not_before_cutoff' };
  const targetIdentity = {
    eventId: audit.eventId, athleteId: audit.athleteId, teamId: audit.teamId, opponentId: audit.opponentId,
    startAt: actualStartAt, cutoff, season: target.season, phase: target.phase
  };
  return {
    candidate: {
      observationId: audit.observationId, target: targetIdentity,
      targetEvidence: { ...targetIdentity, sourceRef: target.sourceRef },
      evidenceMode: context.evidenceMode, market: audit.market,
      line: {
        value: audit.line, originalLine: audit.lexical.line,
        kind: audit.synthetic ? 'synthetic_research' : 'observed_bookmaker',
        sourceId: audit.sourceReferences.quote, observedAt: audit.captureAt,
        availabilityRef: 'collector-observation:' + audit.observationDigest,
        sourceEventId: audit.eventId, bookmaker: audit.synthetic ? null : ATTRIBUTION
      },
      archiveCoverage: target.archiveCoverage
    }
  };
}

function readVerifiedExport(file, verifyFile, format) {
  const verified = verifyFile(file);
  const bytes = format.readBounded(file, MAX_EXPORT_BYTES);
  if (format.sha(bytes) !== verified.fileSha256) {
    throw Object.assign(new Error('Export changed after verification.'), { code: 'EXPORT_CHANGED_AFTER_VERIFICATION' });
  }
  return { verified, bundle: format.parse(bytes, MAX_EXPORT_BYTES).data };
}

const captureKey = audit => JSON.stringify([audit.eventId, audit.athleteId, audit.market, audit.line, audit.captureAt]);

function buildReport(exportFiles, context, targets, verifyFile, format) {
  const exports = [];
  const diagnostics = [];
  const operations = [];
  const observations = [];
  const keys = new Map();
  for (const [exportIndex, file] of exportFiles.entries()) {
    let verified;
    let bundle;
    try {
      ({ verified, bundle } = readVerifiedExport(file, verifyFile, format));
    } catch (error) {
      const code = /^[A-Z][A-Z_]{1,63}$/.test(error.code ?? '') ? error.code : 'EXPORT_VERIFICATION_FAILED';
      diagnostics.push({ exportIndex, code });
      continue;
    }
    exports.push({ exportIndex, ...verified, version: bundle.version });
    if (verified.synthetic !== (context.datasetKind === 'synthetic')) {
      throw Object.assign(new Error('Verified export classification does not match the requested dataset kind.'), {
        code: 'DATASET_KIND_MISMATCH', exportIndex
      });
    }
    for (const entry of bundle.content.attempts) {
      if (!entry.observation || entry.operation.status !== 'COMPLETE') {
        operations.push({ exportIndex, operationId: entry.operation.id, mode: entry.operation.mode, status: entry.operation.status });
        diagnostics.push({ exportIndex, operationId: entry.operation.id,
          code: entry.sources?.length ? 'source_only_evidence' : 'completed_observation_unavailable' });
        continue;
      }
      const audit = observationAudit(entry, bundle);
      const target = targets.get(targetKey(audit.eventId, audit.athleteId));
      const mapped = candidateFor(audit, target, context);
      const row = { exportIndex, ...audit, actualStartAt: time(target?.actualStartAt) ? target.actualStartAt : null,
        actualStartSourceRef: reference(target?.sourceRef) ? target.sourceRef : null,
        season: Number.isSafeInteger(target?.season) ? target.season : null, phase: target?.phase === 'regular' ? 'regular' : null,
        cutoff: time(target?.cutoff) ? target.cutoff : null, status: mapped.reason ?? 'admitted' };
      const key = captureKey(audit);
      if (!keys.has(key)) keys.set(key, []);
      keys.get(key).push({ row, candidate: mapped.candidate });
      observations.push(row);
    }
  }
  const candidates = [];
  for (const copies of keys.values()) {
    if (copies.length > 1) {
      // A repeated capture cannot supply two forecasts. Differences in the quote or identity quarantine the whole group.
      const quoteKeys = copies.map(({ row }) => JSON.stringify([row.teamId, row.opponentId, row.marketId,
        row.digests.quote, row.digests.odds]));
      const reason = new Set(quoteKeys).size > 1 ? 'conflicting_duplicate_observation' : 'duplicate_observation';
      for (const { row } of copies) row.status = reason;
    } else if (copies[0].candidate) candidates.push(copies[0].candidate);
  }
  if (candidates.length > MAX_OBSERVATIONS) throw new RangeError('Too many observations for one Research Center report.');
  const report = rankResearchCandidates({
    schemaVersion: 1, reportCutoff: context.reportCutoff, datasetKind: context.datasetKind,
    historyByAthlete: context.historyByAthlete, candidates
  });
  validateResearchReport(report);
  if (Buffer.byteLength(JSON.stringify(report) + '\n') > MAX_REPORT_BYTES) throw new RangeError('Generated report exceeds the import limit.');
  const ranked = new Map(report.groups.flatMap(group => group.observations).map(row => [row.observationId, row]));
  for (const audit of observations) {
    const row = audit.status === 'admitted' ? ranked.get(audit.observationId) : null;
    if (row) audit.status = row.classification;
    if (audit.status !== 'research_ready') diagnostics.push({
      exportIndex: audit.exportIndex, observationId: audit.observationId, code: audit.status,
      ...(row ? { reasons: row.explanations.map(item => item.code) } : {})
    });
  }
  return {
    report,
    audit: { schemaVersion: 1, verifierSourceCommit: COLLECTOR_SOURCE_COMMIT, datasetKind: context.datasetKind,
      evidenceMode: context.evidenceMode, reportCutoff: context.reportCutoff, bookmakerVerification: 'UNVERIFIED',
      sourceAuthenticity: 'not_independently_authenticated', exports, operations, observations },
    diagnostics
  };
}

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

export function readProspectiveCollectorObservation({ exportFile, observationDigest, repository = repoRoot }) {
  if (!reference(exportFile) || typeof observationDigest !== 'string' || !/^[a-f0-9]{64}$/.test(observationDigest)) {
    throw new TypeError('Expected an explicit export path and observation digest.');
  }
  return withPinnedVerifier(repository, (verify, format) => {
    const { verified, bundle } = readVerifiedExport(exportFile, verify, format);
    const completed = bundle.content.attempts.filter(entry => entry.operation.status === 'COMPLETE' && entry.observation);
    const matches = completed.filter(entry => entry.observation.digest === observationDigest);
    if (matches.length !== 1) throw new Error('Exactly one completed observation must match the requested digest.');
    const [entry] = matches;
    const observation = observationAudit(entry, bundle);
    if (completed.filter(copy => captureKey(observationAudit(copy, bundle)) === captureKey(observation)).length !== 1) {
      throw new Error('Duplicate or conflicting capture evidence.');
    }
    const { bound } = entry.observation.body;
    return {
      observation, verifierSourceCommit: COLLECTOR_SOURCE_COMMIT, exportFileSha256: verified.fileSha256,
      pregame: { status: bound.event.status.type.state, observedAt: bound.capturedAt,
        source: 'ESPN_SCOREBOARD', sourceSha256: bound.scoreboardSource }
    };
  });
}

export function generateEvidenceBridgeReport({ exportFiles, context, repository = repoRoot }) {
  if (!Array.isArray(exportFiles) || exportFiles.length > 32 || !exportFiles.every(reference)) {
    throw new TypeError('Expected up to 32 explicit local export file paths.');
  }
  const targets = collectTargets(context);
  return withPinnedVerifier(repository, (verify, format) => buildReport(exportFiles, context, targets, verify, format));
}

export function runEvidenceBridge({ contextFile, outDirectory, exportFiles, repository = repoRoot }) {
  if (!Array.isArray(exportFiles) || !exportFiles.length || exportFiles.length > 32 || !exportFiles.every(reference)) {
    throw new TypeError('Expected one to 32 explicit local export file paths.');
  }
  const result = withPinnedVerifier(repository, (verify, format) => {
    const context = format.parse(format.readBounded(contextFile, MAX_CONTEXT_BYTES), MAX_CONTEXT_BYTES).data;
    return buildReport(exportFiles, context, collectTargets(context), verify, format);
  });
  const dir = resolve(outDirectory);
  mkdirSync(dir, { mode: 0o700 });
  for (const [key, value] of Object.entries(result)) {
    writeFileSync(join(dir, key + '.json'), JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  }
  return result.report.summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , contextFile, outDirectory, ...exportFiles] = process.argv;
  if (!contextFile || !outDirectory || !exportFiles.length) {
    console.error('Usage: node tools/offline-evidence-bridge.mjs context.json new-output-directory export.json [...]');
    process.exitCode = 1;
  } else {
    try {
      console.log(JSON.stringify(runEvidenceBridge({ contextFile, outDirectory, exportFiles })));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
