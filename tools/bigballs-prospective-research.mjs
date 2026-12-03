import { readFileSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeBigBalls } from './bigballs-history.mjs';
import { buildPlayerStatisticalFeatures } from '../player-statistical-features.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';
import { estimateMarketProbabilities } from '../market-probabilities.mjs';

export const contract = 'bigballs:nba:ordinal-prospective-research:v1';
const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const inputs = ['lookupStem', 'logStem', 'matchStem', 'firstBoxStem', 'batchDirectory'];

function requireResearch(condition, message) {
  if (!condition) throw new TypeError(message);
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function syntheticLines(lines) {
  requireResearch(lines !== null && typeof lines === 'object' && !Array.isArray(lines),
    'Expected a map of explicitly synthetic research lines');
  return Object.fromEntries(Object.entries(lines).map(([market, line]) => {
    requireResearch(markets.includes(market) && exactKeys(line, ['kind', 'value']) &&
      line.kind === 'synthetic_research', 'Only explicitly synthetic research lines are supported');
    return [market, { kind: line.kind, value: line.value }];
  }));
}

export function buildBigBallsResearch(request) {
  const startedAt = Date.now();
  requireResearch(exactKeys(request, ['contract', 'subjectKey', 'cutoffUtc', 'rawEvidence', 'syntheticLines']) &&
    request.contract === contract, 'Expected a version 1 provider-native research request');
  requireResearch(typeof request.subjectKey === 'string' &&
    /^bigballs:nba:player:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(request.subjectKey),
  'Expected a namespaced Big Balls player key');
  requireResearch(exactKeys(request.rawEvidence, inputs) &&
    inputs.every(key => typeof request.rawEvidence[key] === 'string' && request.rawEvidence[key].length),
  'Expected paths to retained raw responses and sidecars');
  const cutoff = Date.parse(request.cutoffUtc);
  requireResearch(typeof request.cutoffUtc === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(request.cutoffUtc) &&
    Number.isFinite(cutoff) && new Date(cutoff).toISOString().slice(0, 10) === request.cutoffUtc.slice(0, 10) &&
    cutoff <= startedAt, 'Expected a valid UTC cutoff no later than generation');
  const lines = syntheticLines(request.syntheticLines);
  const { dataset, report } = normalizeBigBalls({ ...request.rawEvidence, cutoffUtc: request.cutoffUtc });
  return buildResearchFromHistory({ dataset, report, subjectKey: request.subjectKey,
    cutoffUtc: request.cutoffUtc, lines, season: 2027 });
}

export function buildResearchFromHistory({ dataset, report, subjectKey, cutoffUtc, lines, season }) {
  lines = syntheticLines(lines);
  const cutoff = Date.parse(cutoffUtc);
  requireResearch(dataset.subject.key === subjectKey, 'Subject identity conflicts with the raw lookup');

  const dates = new Set();
  const matchKeys = new Set();
  const engineKeys = new Map();
  const engineId = (identity) => {
    const key = identity.key.replaceAll(':', '_');
    engineKeys.set(key, identity.key);
    return key;
  };
  const athleteId = engineId(dataset.subject);
  const engineRows = dataset.appearances.map((row, index) => {
    const day = row.chronology.nbaLocalGameDate;
    const person = row.subjectAppearance;
    requireResearch(row.match.namespace === 'bigballs:nba' && !matchKeys.has(row.match.key) &&
      person.player.key === dataset.subject.key && person.team.key === row.teams[person.side].key &&
      row.phase === 'regular' && row.providerStatus === 'finished' && row.seasonEndingYear === season &&
      person.identityStatus === 'unique' && person.participation === 'played' && person.statsComplete &&
      row.joinedEvidenceObservedByEpochMs < cutoff, 'Ineligible or duplicate provider-native appearance');
    requireResearch(/^\d{4}-\d\d-\d\d$/.test(day) && !dates.has(day) &&
      (index === 0 || day > dataset.appearances[index - 1].chronology.nbaLocalGameDate),
    'Ambiguous or unresolved provider-local game date ordering');
    dates.add(day);
    matchKeys.add(row.match.key);
    const opponent = row.teams[person.side === 'home' ? 'away' : 'home'];
    // These are ranks used by the existing engine's comparisons. No clock runs on this axis.
    const rank = index + 1;
    return {
      id: engineId(row.match), athleteId, teamId: engineId(person.team), opponentId: engineId(opponent),
      venue: person.side, season, date: rank, completedAt: rank, completed: true, played: true,
      stats: { ...person.stats, MIN: person.minutes.exactSeconds === null
        ? person.minutes.wholeMinutes : person.minutes.exactSeconds / 60 }
    };
  });

  // Real availability is checked above. The engines only see the relative ordering within the admitted set.
  const profile = buildPlayerStatisticalFeatures({ appearances: engineRows, athleteId, season,
    cutoff: engineRows.length + 1, lines: Object.fromEntries(Object.entries(lines).map(([market, line]) => [market, line.value])) });
  requireResearch(profile.dataQuality.acceptedAppearances === engineRows.length &&
    profile.dataQuality.invalidMinutesValues === 0 && profile.dataQuality.invalidStatisticValues === 0,
  'Statistical feature engine rejected provider-native inputs');
  const projection = projectPlayerMarkets(profile);
  const probabilities = estimateMarketProbabilities({ profile, projection, lines });
  const window = value => ({ ...value, eventIds: value.eventIds.map(id => engineKeys.get(id)) });
  const groups = (values, identityKeys = false) => Object.fromEntries(Object.entries(values)
    .map(([key, value]) => [identityKeys ? engineKeys.get(key) : key, window(value)]));
  return {
    contract, purpose: 'offline_statistical_research_only',
    subject: dataset.subject, seasonStartingYear: season - 1, seasonEndingYear: season, phase: 'regular',
    cutoffUtc, generatedAtUtc: new Date(Date.now()).toISOString(),
    ordering: { basis: 'provider_reported_nba_local_game_date', independentChronologyVerified: false,
      internalCoordinates: 'appearance_ranks_only', timestampDependentFeatures: 'excluded' },
    eligibility: {
      revalidatedAppearances: report.verifiedAppearances, admittedAppearances: engineRows.length,
      strictEspnForecastEligibleAppearances: 0, excludedByCutoff: report.excludedByCutoff,
      coverage: 'available_only_selected_games',
      prohibitedUses: ['settled_betting_observation', 'validated_recommendation', 'claimed_betting_edge', 'espn_forecast_or_settlement']
    },
    provenance: {
      integrity: 'local_raw_bytes_checked_against_sidecars_not_provider_signed',
      availability: 'latest_retrieval_of_joined_evidence_strictly_before_cutoff',
      sources: dataset.sources, sourcePrecedence: dataset.sourcePrecedence,
      appearances: dataset.appearances.map(({ boxPlayers, ...row }) => row)
    },
    features: {
      schemaVersion: profile.schemaVersion, windows: groups(profile.windows), trends: profile.trends,
      context: { ...profile.context, byVenue: groups(profile.context.byVenue), byOpponent: groups(profile.context.byOpponent, true) },
      dataQuality: profile.dataQuality
    },
    projection: {
      interpretation: 'experimental_unconditioned_next_appearance', modelVersion: projection.modelVersion,
      configuration: projection.configuration, minutes: projection.minutes, markets: projection.markets
    },
    probabilityDemonstrations: {
      interpretation: 'synthetic_lines_experimental_uncalibrated', schemaVersion: probabilities.schemaVersion,
      models: probabilities.probabilityModels, probabilitySumTolerance: probabilities.probabilitySumTolerance,
      markets: Object.fromEntries(Object.entries(probabilities.markets).filter(([market]) => Object.hasOwn(lines, market)))
    }
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [requestFile, outputFile, ...extra] = process.argv.slice(2);
    requireResearch(requestFile && outputFile && !extra.length,
      'Usage: node tools/bigballs-prospective-research.mjs PRIVATE_REQUEST_JSON PRIVATE_REPORT_JSON');
    const parent = realpathSync(dirname(resolve(outputFile)));
    for (let cursor = parent; ; cursor = dirname(cursor)) {
      requireResearch(!existsSync(join(cursor, '.git')), 'Private output must be outside Git worktrees');
      if (dirname(cursor) === cursor) break;
    }
    const report = buildBigBallsResearch(JSON.parse(readFileSync(requestFile, 'utf8')));
    writeFileSync(join(parent, basename(resolve(outputFile))), JSON.stringify(report, null, 2) + '\n',
      { flag: 'wx', mode: 0o600 });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
