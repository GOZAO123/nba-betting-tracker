import { createHash } from 'node:crypto';
import { batch } from '../tests/fixtures/synthetic-historical-fixture.mjs';

export const batchSize = 120;
export const cutoff = '2092-01-01T00:00:00.000Z';
export const laterCutoff = '2097-01-01T00:00:00.000Z';
const earlyReceipt = '2090-01-01T00:00:00.000Z';
const lateReceipt = '2095-01-01T00:00:00.000Z';
const correctionReceipt = '2096-01-01T00:00:00.000Z';
const sources = ['synthetic-bench-a', 'synthetic-bench-b'];
const correctionsPerProvider = 8;
const mappingsPerProvider = 12;
const pad = (n, width) => String(n).padStart(width, '0');

export function workload(target, seed, stressMappings = 0, batchRows = batchSize, identityDensity = false) {
  if (!Number.isSafeInteger(target) || target < 1 || target > 1_500_000 ||
      !Number.isInteger(batchRows) || batchRows < 8 || batchRows > batchSize || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('Invalid workload');
  if (identityDensity && (target < 1440 || batchRows !== batchSize || stressMappings)) {
    throw new Error('Identity density requires 720 appearances per provider and standard batching');
  }
  return sources.map((provider, i) => ({
    provider, count: i === 0 ? Math.ceil(target / 2) : Math.floor(target / 2), seed, stressMappings, batchRows, identityDensity
  })).filter(group => group.count);
}

function sample(seed, index) {
  let bits = Math.imul((seed ^ index) + 1, 0x9e3779b1);
  bits = Math.imul(bits ^ (bits >>> 16), 0x85ebca6b);
  return (bits ^ (bits >>> 13)) >>> 0;
}
function appearance(group, index, corrected = false) {
  const x = sample(group.seed, index);
  const position = index % 24;
  const game = Math.floor(index / 24);
  const season = Math.floor(game / 900);
  const day = Math.floor((game % 900) / 10);
  const time = Date.UTC(2000 + season, 9, day + 1, 4);
  const unknownTime = index >= 8 && index % 31 === 0;
  const participation = index >= 8 && index % 19 === 0 ? 'dnp' :
    index >= 8 && index % 23 === 0 ? 'unknown' : 'played';
  const whole = (index % 3 === 0);
  const minutes = 8 + x % 30;
  const seconds = x % 60;
  const played = participation === 'played';
  return {
    game: pad(game, 7), athlete: pad((game % (group.identityDensity ? 25 : 10)) * 24 + position, 4),
    team: group.identityDensity ? pad((game + 7 * Math.floor(position / 12)) % 30, 3) : pad((game % 10) * 2 + Math.floor(position / 12) + (Math.floor(game / 10) % 2) * 20, 3),
    locator: 'row-' + (index % batchSize),
    finalAt: unknownTime ? null : new Date(time).toISOString(),
    publishedAt: corrected ? correctionReceipt : unknownTime ? null : new Date(time + 600000).toISOString(),
    participation,
    minutes: !played ? null : whole ? { raw: String(minutes), precision: 'whole-minute', value: minutes } :
      { raw: pad(minutes, 2) + ':' + pad(seconds, 2), precision: 'second', value: minutes * 60 + seconds },
    stats: { PTS: played ? x % 45 + Number(corrected) : null, REB: played ? (x >>> 5) % 18 : null,
      AST: played && index % 17 !== 0 ? (x >>> 10) % 14 : null, '3PT': played ? (x >>> 15) % 9 : null },
    correction: null
  };
}
function bulkReceipt(index, batchRows) {
  return Math.floor(index / batchRows) % 11 === 10 ? lateReceipt : earlyReceipt;
}
function alias(index) {
  return { kind: 'athlete', native: pad(index, 4), target: 'shared-' + pad(index, 4), locator: 'map-' + index };
}
export function* bulkBatches(group) {
  let previousCursor = null;
  const observed = { athlete: new Set(), team: new Set() };
  const pending = [];
  for (let start = 0; start < group.count; start += group.batchRows) {
    const batchId = group.provider + '-bulk-' + start;
    const rows = Array.from({ length: Math.min(group.batchRows, group.count - start) }, (_, n) =>
      appearance(group, start + n));
    const mappingCount = group.stressMappings || (start === 0 ? mappingsPerProvider : 0);
    let mappings;
    if (group.identityDensity) {
      for (const row of rows) {
        for (const kind of ['athlete', 'team']) {
          const native = row[kind];
          if (observed[kind].has(native)) continue;
          observed[kind].add(native);
          pending.push({ kind, native, target: 'canonical-' + kind + '-' + native, locator: 'identity-' + kind + '-' + native });
        }
      }
      mappings = pending.splice(0, batchSize);
    } else {
      mappings = Array.from({ length: Math.min(mappingCount, rows.length) }, (_, i) => alias(start + i));
    }
    yield batch({ batchId, provider: group.provider, previousCursor, retrieved: bulkReceipt(start, group.batchRows), rows, mappings,
      extra: { provenance: { provider: group.provider } } });
    previousCursor = batchId;
  }
  if (pending.length) throw new Error('Incomplete synthetic identity evidence');
}
export function correctionBatch(group, parentIds) {
  const rows = Array.from({ length: Math.min(correctionsPerProvider, group.count) }, (_, index) => ({
    ...appearance(group, index, true), correction: { parent: parentIds[index], locator: 'correction-' + index }
  }));
  return batch({ batchId: group.provider + '-corrections', stream: 'corrections',
    provider: group.provider, retrieved: correctionReceipt, rows,
    extra: { provenance: { provider: group.provider } } });
}

export function project(source, row, retrievedAt, corrected) {
  return [source, row.game, row.athlete, row.team, row.finalAt, row.publishedAt, retrievedAt,
    row.participation, row.minutes?.raw ?? null, row.minutes?.precision ?? null, row.minutes?.value ?? null,
    row.stats.PTS, row.stats.REB, row.stats.AST, row.stats['3PT'], corrected];
}
export function expectedView(groups, kind, limit = Infinity) {
  // Predict order, eligibility and corrected values from input coordinates, independent of stored
  // revision IDs, manifest digests, batch results, pagination and SQL.
  const hash = createHash('sha256');
  let rows = 0;
  for (const group of groups) {
    for (let index = 0; index < group.count && rows < limit; index++) {
      const corrected = (kind === 'latest' || kind === 'late-as-of') && index < correctionsPerProvider;
      const row = appearance(group, index, corrected);
      const retrieved = corrected ? correctionReceipt : bulkReceipt(index, group.batchRows);
      if ((kind === 'as-of' && (!row.publishedAt || retrieved >= cutoff)) ||
          (kind === 'late-as-of' && (!row.publishedAt || retrieved >= laterCutoff))) continue;
      hash.update(JSON.stringify(project(group.provider, row, retrieved, corrected)) + '\n');
      rows++;
    }
  }
  return { rows, digest: hash.digest('hex') };
}
export function expectedCounts(groups) {
  return groups.reduce((out, group) => {
    const batches = Math.ceil(group.count / group.batchRows);
    const corrections = Math.min(correctionsPerProvider, group.count);
    out.appearances += group.count;
    out.revisions += group.count + corrections;
    out.corrections += corrections;
    out.batches += batches + 1;
    out.deliveries += batches + 1;
    out.artifacts += batches + 1;
    out.mappings += group.identityDensity ? 630 : group.stressMappings
      ? Math.floor(group.count / group.batchRows) * group.stressMappings +
        Math.min(group.stressMappings, group.count % group.batchRows)
      : Math.min(mappingsPerProvider, group.count, group.batchRows);
    return out;
  }, { appearances: 0, revisions: 0, corrections: 0, batches: 0, deliveries: 0, artifacts: 0, mappings: 0 });
}
