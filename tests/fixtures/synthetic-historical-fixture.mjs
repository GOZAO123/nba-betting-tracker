import { createHash } from 'node:crypto';

export const contract = 'nba-historical-synthetic-v2';
export const finalAt = '2026-01-01T04:00:00.000Z';
export const publishedAt = '2026-01-01T04:10:00.000Z';
export const receivedAt = '2026-01-01T05:00:00.000Z';
export const late = '2026-01-03T05:00:00.000Z';

export function appearance(changes = {}) {
  return { game: '0001', team: '001', athlete: '0002', locator: 'row1', publishedAt, finalAt,
    participation: 'played', minutes: { raw: '12:34', precision: 'second', value: 754 },
    stats: { PTS: 0, REB: 0, AST: 0, '3PT': 0 }, correction: null, ...changes };
}

export function batch({ batchId = 'batch1', deliveryId = batchId + '-delivery',
  provider = 'synthetic-alpha', stream = 'games', previousCursor = null, nextCursor = batchId,
  retrieved = receivedAt, rows = [appearance()], mappings = [], extra = {} } = {}) {
  const records = {};
  for (const row of rows) {
    records[row.locator] = { game: row.game, team: row.team, athlete: row.athlete,
      publishedAt: row.publishedAt, finalAt: row.finalAt,
      minutes: row.minutes === null ? null : { raw: row.minutes.raw, precision: row.minutes.precision },
      participation: row.participation, stats: row.stats };
    if (row.correction) {
      records[row.correction.locator] = { corrects: row.correction.parent, row: row.locator };
    }
  }
  for (const mapping of mappings) records[mapping.locator] = { ...mapping };
  const bytes = Buffer.from(JSON.stringify({ contract, synthetic: true, records: { ...records, ...extra } }));
  return { manifest: { contract, synthetic: true, provider, stream, batchId, deliveryId,
    digest: createHash('sha256').update(bytes).digest('hex'), bytes, previousCursor, nextCursor,
    receivedAt: retrieved, mappings }, rows };
}

export function correction(parent, { batchId = 'batch2', previousCursor = 'batch1', points = 7, team = '001' } = {}) {
  return batch({ batchId, previousCursor, retrieved: late, rows: [appearance({
    team, publishedAt: late, stats: { PTS: points, REB: 0, AST: 0, '3PT': 0 },
    correction: { parent, locator: 'correction1' }
  })] });
}
