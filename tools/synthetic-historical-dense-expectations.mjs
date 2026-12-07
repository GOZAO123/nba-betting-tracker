import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { bulkBatches, correctionBatch, cutoff, laterCutoff } from './synthetic-historical-benchmark-data.mjs';

const hash = () => createHash('sha256');
const sha = value => hash().update(value).digest('hex');
const append = (digest, record) => digest.update(JSON.stringify(record) + '\n');

function evidenceRow(manifest, row) {
  const { provider: source, digest, receivedAt: retrievedAt } = manifest;
  const { game, athlete, team, locator, publishedAt, finalAt, participation, minutes, stats, correction } = row;
  const body = { team, locator, publishedAt, finalAt, participation, minutes, stats, correction };
  const subject = JSON.stringify([source, game, athlete]);
  const revision = sha(JSON.stringify([subject, digest, JSON.stringify(body)]));
  return { source, game, athlete, revision, digest, retrievedAt, ...body };
}

export function denseExpectations(groups) {
  const selectors = { initial: null, latest: null, 'as-of': cutoff, 'late-as-of': laterCutoff };
  const states = Object.fromEntries(Object.keys(selectors).map(name => [name, { digest: hash(), rows: 0 }]));
  const mappings = [];
  const canonical = { athlete: new Set(), team: new Set() };
  const byProvider = {};
  const mappingArtifacts = new Set();
  for (const group of groups) {
    const native = { athlete: new Set(), team: new Set(), game: new Set() };
    for (const { manifest, rows } of bulkBatches(group)) {
      const baseline = rows.map(row => evidenceRow(manifest, row));
      let replacements = [];
      if (manifest.previousCursor === null) {
        const batch = correctionBatch(group, baseline.slice(0, 8).map(row => row.revision));
        replacements = batch.rows.map(row => evidenceRow(batch.manifest, row));
      }
      for (const [index, row] of baseline.entries()) {
        for (const kind of Object.keys(native)) native[kind].add(row[kind]);
        for (const [name, state] of Object.entries(states)) {
          const selected = (name === 'latest' || name === 'late-as-of') ? replacements[index] ?? row : row;
          const until = selectors[name];
          if (until && (!selected.finalAt || !selected.publishedAt || selected.retrievedAt >= until ||
              selected.finalAt >= until || selected.publishedAt >= until)) continue;
          append(state.digest, selected);
          state.rows++;
        }
      }
      assert.equal(manifest.digest, sha(manifest.bytes));
      for (const { kind, native: id, target, locator } of manifest.mappings) {
        canonical[kind].add(target);
        mappingArtifacts.add(manifest.digest);
        mappings.push({ record: { provider: group.provider, kind, native: id, target, locator, digest: manifest.digest },
          receivedAt: manifest.receivedAt });
      }
    }
    byProvider[group.provider] = Object.fromEntries(Object.entries(native).map(([kind, ids]) => [kind, ids.size]));
    assert.equal(byProvider[group.provider].athlete, 600);
    assert.equal(byProvider[group.provider].team, 30);
  }
  const key = ({ record: { provider, kind, native } }) => JSON.stringify([provider, kind, native]);
  mappings.sort((a, b) => key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  assert.equal(new Set(mappings.map(key)).size, 1260);
  assert.equal(canonical.athlete.size, 600);
  assert.equal(canonical.team.size, 30);
  const views = Object.fromEntries(Object.entries(states).map(([name, state]) => {
    const digest = hash();
    let mappingCount = 0;
    for (const item of mappings) {
      if (selectors[name] && item.receivedAt >= selectors[name]) continue;
      append(digest, item.record);
      mappingCount++;
    }
    return [name, { rows: state.rows, appearanceDigest: state.digest.digest('hex'), mappingCount, mappingDigest: digest.digest('hex') }];
  }));
  return { views, coverage: { canonicalAthletes: canonical.athlete.size, canonicalTeams: canonical.team.size,
    byProvider, mappingCount: mappings.length, mappingEvidenceArtifacts: mappingArtifacts.size } };
}

export function verifyDenseView(snapshotId, view, logical, evidence) {
  const { research, receipt, rows, digest, mappingCount, validatedMappings, appearanceDigest, mappingDigest } = view;
  assert.equal(research, true);
  assert.deepEqual(receipt, { kind: 'complete-verified-snapshot-traversal', snapshotId, provider: null,
    appearances: { count: evidence.rows, digest: evidence.appearanceDigest },
    mappings: { count: evidence.mappingCount, digest: evidence.mappingDigest } });
  assert.deepEqual({ rows, digest }, logical);
  assert.deepEqual({ rows, mappingCount, appearanceDigest, mappingDigest }, evidence);
  assert.equal(validatedMappings, mappingCount);
}
