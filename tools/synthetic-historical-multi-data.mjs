import assert from 'node:assert/strict';
import { batch } from '../tests/fixtures/synthetic-historical-fixture.mjs';

export const multiLifecycle = 7;
export const multiSeed = 770068;
export const fullTarget = 100000;
export const rehearsalTargets = Object.freeze([5760, 14400]);
export const multiBatchSize = 120;
export const cutoffs = Object.freeze({ 'as-of': '2081-09-01T00:00:00.000Z', 'late-as-of': '2083-09-01T00:00:00.000Z' });
const years = [2080, 2081, 2082, 2083];
const providers = ['synthetic-season-a', 'synthetic-season-b'];
const indexes = [0, 1, 2, 3, 120, 121, 122, 123];
const eligibleTargets = [...rehearsalTargets, fullTarget];
const pad = (value, n) => String(value).padStart(n, '0');
const date = (year, month, day, hour = 0, minute = 0) => new Date(Date.UTC(year, month - 1, day, hour, minute)).toISOString();

export function multiTargetAllowed(target) {
  return eligibleTargets.includes(target);
}

export function multiWorkload(target, seed) {
  assert.ok(multiTargetAllowed(target) && seed === multiSeed, 'Invalid multi-season target or seed');
  return providers.flatMap(provider => years.map((year, partition) => ({
    provider, year, partition, key: provider + '-' + year, count: target / 8, seed
  })));
}

function rowFor(group, index) {
  const game = Math.floor(index / 24);
  const position = index % 24;
  const bits = Math.imul((group.seed ^ index ^ (group.partition << 21)) + 1, 0x9e3779b1) >>> 0;
  const special = indexes.includes(index);
  const unknownTime = !special && index % 31 === 0;
  const participation = !special && index % 19 === 0 ? 'dnp' :
    !special && index % 23 === 0 ? 'unknown' : 'played';
  const played = participation === 'played';
  const minutes = 8 + bits % 30;
  const seconds = bits % 60;
  const day = 1 + Math.floor(game / 8);
  return {
    game: group.year + '-' + pad(game, 5),
    athlete: pad(group.partition * 100 + (game % 25) * 24 + position, 4),
    team: pad((game + 3 * group.partition + 7 * Math.floor(position / 12)) % 30, 3),
    locator: 'row-' + (index % multiBatchSize),
    publishedAt: unknownTime ? null : date(group.year, 10, day, 5, 10),
    finalAt: unknownTime ? null : date(group.year, 10, day, 5),
    participation,
    minutes: !played ? null : index % 3 === 0 ? { raw: String(minutes), precision: 'whole-minute', value: minutes } :
      { raw: pad(minutes, 2) + ':' + pad(seconds, 2), precision: 'second', value: minutes * 60 + seconds },
    stats: { PTS: played ? bits % 45 : null, REB: played ? (bits >>> 4) % 18 : null,
      AST: played && index % 17 !== 0 ? (bits >>> 9) % 14 : null, '3PT': played ? (bits >>> 15) % 9 : null },
    correction: null
  };
}

export function multiSubject(provider, row) {
  return JSON.stringify([provider, row.game, row.athlete]);
}

export function multiCorrectionSubject(group, row) {
  const game = Number(row.game.slice(-5));
  const position = Number(row.athlete) - group.partition * 100 - (game % 25) * 24;
  return indexes.includes(game * 24 + position);
}

export function* multiBulk(group, observed) {
  let previousCursor = null;
  const pending = [];
  for (let start = 0; start < group.count; start += multiBatchSize) {
    const ordinal = start / multiBatchSize;
    const batchId = group.key + '-bulk-' + start;
    const rows = Array.from({ length: Math.min(multiBatchSize, group.count - start) }, (_, index) => rowFor(group, start + index));
    for (const row of rows) {
      for (const kind of ['athlete', 'team']) {
        const native = row[kind];
        const key = JSON.stringify([group.provider, kind, native]);
        if (observed.has(key)) continue;
        observed.add(key);
        pending.push({ kind, native, target: 'canonical-' + kind + '-' + native, locator: 'identity-' + kind + '-' + native });
      }
    }
    const received = ordinal === 1 ? date(group.year + 1, 9, 1) :
      ordinal >= 12 && ordinal % 13 === 12 ? date(group.year + 1, 10, 7) :
        date(group.year, 10, 1 + Math.floor((start + rows.length - 1) / 192), 12);
    yield batch({ batchId, provider: group.provider, stream: 'games-' + group.year,
      previousCursor, retrieved: received, rows, mappings: pending.splice(0, multiBatchSize),
      extra: { provenance: { batchId, partition: group.year } } });
    previousCursor = batchId;
  }
  assert.equal(pending.length, 0, 'Unemitted mapping evidence');
}

export function multiCorrectionBatch(group, parentIds) {
  const received = date(group.year + 1, 11, 15, 12);
  const rows = indexes.map((index, ordinal) => {
    const prior = rowFor(group, index);
    const parent = parentIds.get(multiSubject(group.provider, prior));
    assert.match(parent ?? '', /^[0-9a-f]{64}$/, 'Missing season-specific correction parent');
    return { ...prior, locator: 'row-' + ordinal, publishedAt: received, stats: { ...prior.stats, PTS: prior.stats.PTS + 1 },
      correction: { parent, locator: 'correction-' + ordinal } };
  });
  const batchId = group.key + '-corrections';
  return batch({ batchId, provider: group.provider, stream: 'corrections-' + group.year,
    retrieved: received, rows, extra: { provenance: { batchId, partition: group.year } } });
}

export const multiSpecification = Object.freeze({
  seed: multiSeed, fullTarget, rehearsalTargets, providers, years, cutoffs, partitions: 4, batchSize: multiBatchSize,
  appearancesPerProviderPartition: 12500, finalBatchRows: 20, correctionsPerProviderPartition: indexes.length,
  canonicalTeams: 30, activeAthletesPerPartition: 600, canonicalAthletes: 900, mappings: 1860,
  athleteCohorts: ['0000–0599', '0100–0699', '0200–0799', '0300–0899'], correctionIndexes: indexes,
  ordering: 'Provider, season-prefixed game, athlete. The store sorts provider-scoped subjects as ASCII JSON keys.',
  receipts: 'Ordinal 1 arrives exactly September 1 of the following year. Ordinals 12, 25, etc. arrive October 7 of the following year. Other batches arrive at noon on the final game date represented in the batch.',
  corrections: 'Eight subjects in the first two bulk batches per provider-season. Corrections arrive November 15 of the following year and bind the original revision by subject.',
  cursorOrder: 'Import is provider/season/batch order, independent of receipt-time ordering. Each provider-season uses separate games and corrections streams.'
});
