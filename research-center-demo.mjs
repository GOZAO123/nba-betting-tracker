import { rankResearchCandidates } from './research-candidate-ranking.mjs';

const day = 86400000;
const reportCutoff = Date.UTC(2026, 9, 25, 16);
const startAt = reportCutoff + 4 * 3600000;
const players = [
  { id: 'demo-orbit', label: 'Jordan Orbit · synthetic', games: 20 },
  { id: 'demo-lumen', label: 'Riley Lumen · synthetic', games: 12 },
  { id: 'demo-cove', label: 'Casey Cove · synthetic', games: 4 }
];

export function createSyntheticResearchDemo({ workflow = false } = {}) {
  const historyByAthlete = Object.fromEntries(players.map(({ id, games }) => [id, Array.from({ length: games }, (_, i) => {
    const eventId = id + '-game-' + (i + 1);
    const start = reportCutoff - (games - i) * day;
    const finalAt = start + 2 * 3600000;
    return {
      event: { id: eventId, startAt: start, finalAt, status: 'final', season: 2027, phase: 'regular',
        teamIds: ['demo-comets', 'demo-drift'], homeTeamId: 'demo-comets' },
      result: { eventId, athleteId: id, teamId: 'demo-comets', status: 'final', participation: 'played',
        stats: { PTS: 14 + i % 7, REB: 3 + i % 4, AST: 2 + i % 3, '3PT': i % 4, MIN: 23 + i % 9 } },
      observation: id === 'demo-lumen' ? { kind: 'retrospective_download' }
        : { kind: 'archived_snapshot', observedAt: finalAt + 3600000 }
    };
  })]));
  const candidate = (index, market, value) => {
    const { id } = players[index];
    const target = { eventId: 'demo-target', athleteId: id, teamId: 'demo-comets', opponentId: 'demo-drift',
      season: 2027, phase: 'regular', startAt, cutoff: reportCutoff };
    return {
      observationId: id + '-' + market, target, targetEvidence: { ...target, sourceRef: 'synthetic-target' }, market,
      evidenceMode: index === 1 ? 'retrospective_chronological' : 'strict_point_in_time',
      line: value === null ? null : { value, kind: 'synthetic_research' }
    };
  };
  const report = rankResearchCandidates({
    schemaVersion: 1, reportCutoff, datasetKind: 'synthetic', historyByAthlete,
    candidates: workflow
      ? Object.entries({ PTS: 17.5, REB: 4.5, AST: 2.5, '3PT': 1.5, PR: 22.5, PA: 20.5, RA: 7.5, PRA: 25.5 })
        .map(([market, line]) => candidate(0, market, line))
      : [candidate(0, 'PTS', 17), candidate(0, 'PRA', 24.5), candidate(0, 'AST', null),
        candidate(1, 'REB', 4.5), candidate(2, '3PT', 1.5)]
  });
  const labels = new Map(players.map(({ id, label }) => [id, label]));
  for (const group of report.groups) for (const row of group.observations) {
    row.playerLabel = labels.get(row.target.athleteId);
  }
  return report;
}
