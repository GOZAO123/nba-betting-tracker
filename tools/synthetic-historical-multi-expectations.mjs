import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cutoffs, multiBulk, multiCorrectionBatch, multiCorrectionSubject, multiSubject, multiWorkload } from './synthetic-historical-multi-data.mjs';
import { project } from './synthetic-historical-benchmark-data.mjs';

const hash = () => createHash('sha256');
const sha = value => hash().update(value).digest('hex');
const append = (h, entry) => h.update(JSON.stringify(entry) + '\n');

function record(manifest, row) {
  const { provider: source, receivedAt: retrievedAt, digest } = manifest;
  const { game, athlete, team, locator, publishedAt, finalAt, participation, minutes, stats, correction } = row;
  const body = { team, locator, publishedAt, finalAt, participation, minutes, stats, correction };
  const key = JSON.stringify([source, game, athlete]);
  return { source, game, athlete, revision: sha(JSON.stringify([key, digest, JSON.stringify(body)])), digest, retrievedAt, ...body };
}

export function availableAt(row, cutoff) {
  return [row.finalAt, row.publishedAt, row.retrievedAt].every(value => value !== null && value < cutoff);
}

export function multiExpectations(target, seed, onPartition = () => {}) {
  const groups = multiWorkload(target, seed);
  const states = Object.fromEntries(['initial', 'latest', 'as-of', 'late-as-of'].map(id =>
    [id, { rows: 0, corrections: 0, appearance: hash(), logical: hash(), membership: hash(), partitions: {} }]));
  const coverage = {};
  const mappingEvidence = [];
  const observed = new Set();
  const artifacts = new Set();
  const mappingArtifacts = new Set();
  const correctionLineage = [];
  const counts = { appearances: 0, revisions: 0, corrections: 0, batches: 0, deliveries: 0, artifacts: 0, mappings: 0 };
  const boundaries = { receiptEqual: { 'as-of': 0, 'late-as-of': 0 }, mappingEqual: { 'as-of': 0, 'late-as-of': 0 },
    receiptInLaterSeason: 0, unknownTiming: 0 };
  const acceptManifest = ({ manifest }) => {
    assert.equal(manifest.digest, sha(manifest.bytes));
    assert.ok(!artifacts.has(manifest.digest), 'Unexpected duplicate artifact');
    artifacts.add(manifest.digest);
    counts.batches++;
    counts.deliveries++;
  };

  for (const group of groups) {
    const iterator = multiBulk(group, observed);
    const leaders = [iterator.next().value, iterator.next().value];
    const parents = new Map();
    for (const { manifest, rows } of leaders) {
      for (const row of rows) {
        if (multiCorrectionSubject(group, row)) parents.set(multiSubject(group.provider, row), record(manifest, row).revision);
      }
    }
    const changes = multiCorrectionBatch(group, parents);
    acceptManifest(changes);
    const changed = new Map(changes.rows.map(row => {
      const key = multiSubject(group.provider, row);
      const revised = record(changes.manifest, row);
      correctionLineage.push({ subject: JSON.parse(key), parent: parents.get(key), revision: revised.revision,
        retrievedAt: revised.retrievedAt });
      return [key, revised];
    }));
    assert.equal(parents.size, 8);
    assert.equal(changed.size, 8);
    counts.corrections += changed.size;
    const athletes = new Set(), teams = new Set(), games = new Set();
    function consume(item) {
      const { manifest, rows } = item;
      acceptManifest(item);
      counts.appearances += rows.length;
      for (const { kind, native, target, locator } of manifest.mappings) {
        mappingArtifacts.add(manifest.digest);
        for (const [id, time] of Object.entries(cutoffs)) {
          if (manifest.receivedAt === time) boundaries.mappingEqual[id]++;
        }
        mappingEvidence.push({ receivedAt: manifest.receivedAt,
          entry: { provider: group.provider, kind, native, target, locator, digest: manifest.digest } });
      }
      for (const row of rows) {
        const original = record(manifest, row);
        const key = multiSubject(group.provider, row);
        const amendment = changed.get(key);
        athletes.add(row.athlete);
        teams.add(row.team);
        games.add(row.game);
        if (!row.publishedAt || !row.finalAt) boundaries.unknownTiming++;
        if (manifest.receivedAt >= String(group.year + 1) + '-10-01') boundaries.receiptInLaterSeason++;
        for (const [id, time] of Object.entries(cutoffs)) {
          if (manifest.receivedAt === time) boundaries.receiptEqual[id]++;
        }
        for (const [id, state] of Object.entries(states)) {
          const time = cutoffs[id];
          if (time && !availableAt(original, time)) continue;
          const selected = id !== 'initial' && amendment && (!time || availableAt(amendment, time)) ? amendment : original;
          if (selected.correction) state.corrections++;
          state.rows++;
          state.partitions[group.year] = (state.partitions[group.year] ?? 0) + 1;
          append(state.appearance, selected);
          append(state.logical, project(group.provider, selected, selected.retrievedAt, Boolean(selected.correction)));
          append(state.membership, JSON.parse(key));
        }
      }
    }
    for (const item of leaders) consume(item);
    let last = leaders.at(-1);
    for (const item of iterator) { consume(item); last = item; }
    assert.equal(athletes.size, 600);
    assert.equal(teams.size, 30);
    assert.equal(last.rows.length, group.count % 120 || 120);
    coverage[group.key] = { season: group.year, provider: group.provider, rows: group.count,
      nativeGames: games.size, finalBatchRows: last.rows.length, athleteRange: [...athletes].sort().filter((_, i) => i === 0 || i === 599),
      athletes: athletes.size, teams: teams.size };
    onPartition();
  }
  counts.artifacts = artifacts.size;
  counts.revisions = counts.appearances + counts.corrections;
  counts.mappings = mappingEvidence.length;
  assert.equal(counts.appearances, target);
  assert.equal(counts.corrections, 64);
  assert.equal(counts.mappings, 1860);
  assert.equal(observed.size, 1860);
  const key = ({ entry: { provider, kind, native } }) => JSON.stringify([provider, kind, native]);
  mappingEvidence.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  assert.equal(new Set(mappingEvidence.map(key)).size, 1860);
  const views = Object.fromEntries(Object.entries(states).map(([id, state]) => {
    const mapping = hash();
    const eligible = mappingEvidence.filter(item => !cutoffs[id] || item.receivedAt < cutoffs[id]);
    for (const { entry } of eligible) append(mapping, entry);
    const appearanceDigest = state.appearance.digest('hex');
    const mappingDigest = mapping.digest('hex');
    return [id, { rows: state.rows, mappingCount: eligible.length, appearanceDigest, mappingDigest,
      digest: state.logical.digest('hex'), membershipDigest: state.membership.digest('hex'),
      corrections: state.corrections, partitions: state.partitions,
      mappingMembership: eligible.map(({ entry }) => [entry.provider, entry.kind, entry.native]),
      receipt: { kind: 'complete-verified-snapshot-traversal', snapshotId: id, provider: null,
        appearances: { count: state.rows, digest: appearanceDigest }, mappings: { count: eligible.length, digest: mappingDigest } } }];
  }));
  assert.ok(views['as-of'].rows < views['late-as-of'].rows && views['late-as-of'].rows < target);
  assert.ok(views['as-of'].mappingCount < views['late-as-of'].mappingCount && views['late-as-of'].mappingCount < counts.mappings);
  assert.equal(views.initial.corrections, 0);
  assert.equal(views.latest.corrections, 64);
  assert.equal(views['as-of'].corrections, 0);
  assert.equal(views['late-as-of'].corrections, 32);
  return { counts, coverage, boundaries, views, correctionLineage, mappingEvidenceArtifacts: [...mappingArtifacts].sort() };
}
