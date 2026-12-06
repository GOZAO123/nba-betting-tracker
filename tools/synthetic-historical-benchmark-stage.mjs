import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readdirSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { artifactWork } from './synthetic-historical-benchmark-probe.mjs';
import { openSyntheticHistoricalStore } from './synthetic-historical-store.mjs';
import { bulkBatches, correctionBatch, cutoff, laterCutoff, expectedCounts, expectedView, project, workload } from './synthetic-historical-benchmark-data.mjs';

export function byteSize(path) {
  const stat = lstatSync(path);
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) throw new Error('Unexpected nonregular benchmark path');
  let bytes = 0;
  for (const entry of readdirSync(path)) bytes += byteSize(join(path, entry));
  return bytes;
}
export function rssBytes() {
  return Math.max(process.memoryUsage.rss(), process.resourceUsage().maxRSS * 1024);
}
export function diskBytes(path) {
  const stat = statfsSync(path);
  return { available: stat.bavail * stat.bsize, blockBytes: stat.bsize, type: stat.type };
}
export function storage(path) {
  const sqlite = lstatSync(join(path, 'history.sqlite')).size;
  const artifacts = byteSize(join(path, 'artifacts'));
  return { sqlite, artifacts, total: sqlite + artifacts };
}
function timed(operation) {
  const start = performance.now();
  const result = operation();
  return { ms: performance.now() - start, result };
}
function latency(samples) {
  const ordered = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(ordered.length / 2);
  return { samples: ordered.length, medianMs: (ordered[mid] + ordered[Math.ceil(ordered.length / 2) - 1]) / 2,
    p95Ms: ordered[Math.ceil(ordered.length * 0.95) - 1], minMs: ordered[0], maxMs: ordered.at(-1) };
}
function plansAndCounts(path, pagination = {}) {
  const db = new DatabaseSync(join(path, 'history.sqlite'), { readOnly: true });
  try {
    const queries = {
      integrityRevisions: ['SELECT r.*, b.provider, b.received_at, b.digest FROM revision r JOIN batch b ON b.id=r.batch_id WHERE b.digest=?', 'x'],
      integrityMappings: ['SELECT m.kind,m.native_id,m.target,m.locator FROM mapping m JOIN batch b ON b.id=m.batch_id WHERE b.digest=?', 'x'],
      snapshot: ['SELECT revision.*,batch.received_at FROM revision JOIN batch ON batch.id=revision.batch_id ORDER BY subject,id'],
      snapshotMappings: ['SELECT m.provider,m.kind,m.native_id FROM mapping m JOIN batch b ON b.id=m.batch_id WHERE ? IS NULL OR b.received_at < ?', cutoff, cutoff],
      pagination: [`SELECT sr.subject,r.id,r.body,r.parent,b.digest,b.received_at,b.provider
        FROM snapshot_revision sr JOIN revision r ON r.id=sr.revision_id JOIN batch b ON b.id=r.batch_id
        WHERE sr.snapshot_id=? AND (? IS NULL OR sr.subject>?) AND (? IS NULL OR b.provider=?)
        ORDER BY sr.subject LIMIT ?`, 'latest', 'x', 'x', null, null, 121],
      mappings: [`SELECT m.provider,m.kind,m.native_id AS native,m.target,m.locator,b.digest
        FROM snapshot_mapping sm JOIN mapping m USING(provider,kind,native_id) JOIN batch b ON b.id=m.batch_id
        WHERE sm.snapshot_id=? AND (? IS NULL OR m.provider=?) ORDER BY m.provider,m.kind,m.native_id`, 'latest', null, null]
    };
    if (pagination.actualDeepPage) queries.pagination = pagination.actualDeepPage;
    Object.assign(queries, pagination);
    const plans = Object.fromEntries(Object.entries(queries).map(([name, [sql, ...args]]) =>
      [name, db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail)]));
    const counts = db.prepare(`SELECT (SELECT count(DISTINCT subject) FROM revision) AS appearances,
      (SELECT count(*) FROM revision) AS revisions, (SELECT count(*) FROM revision WHERE parent IS NOT NULL) AS corrections,
      (SELECT count(*) FROM batch) AS batches, (SELECT count(*) FROM delivery) AS deliveries,
      (SELECT count(*) FROM artifact) AS artifacts, (SELECT count(*) FROM mapping) AS mappings`).get();
    const settings = {
      sqlite: db.prepare('SELECT sqlite_version() AS version').get().version,
      journalMode: db.prepare('PRAGMA journal_mode').get().journal_mode,
      pageSize: db.prepare('PRAGMA page_size').get().page_size
    };
    const snapshotRows = Object.fromEntries(db.prepare(`SELECT snapshot.id, count(snapshot_revision.subject) AS rows
      FROM snapshot LEFT JOIN snapshot_revision ON snapshot.id=snapshot_revision.snapshot_id
      GROUP BY snapshot.id ORDER BY snapshot.id`).all().map(row => [row.id, row.rows]));
    return { plans, counts: { ...counts }, settings, snapshotRows };
  } finally { db.close(); }
}

function capturePageQuery(store, options) {
  const prepare = DatabaseSync.prototype.prepare;
  let captured;
  try {
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (!sql.includes('FROM snapshot_revision sr JOIN revision r')) return statement;
      return { all(...args) { captured = [sql, ...args]; return statement.all(...args); } };
    };
    store.readSnapshot('latest', options);
    assert.ok(captured, 'Missing snapshot pagination SQL');
    return captured;
  } finally { DatabaseSync.prototype.prepare = prepare; }
}

function readView(store, snapshot, checkpoint, maxPages = Infinity) {
  const expected = createHash('sha256');
  const full = createHash('sha256');
  let after = null;
  let rows = 0;
  let pages = 0;
  let mappingJSON;
  let lastCursor;
  let firstPageMs;
  let deepPageMs;
  const fullPages = [];
  const measurement = timed(() => {
    do {
      lastCursor = after;
      const measured = timed(() => store.readSnapshot(snapshot, { after, limit: 120 }));
      if (pages === 0) firstPageMs = measured.ms;
      deepPageMs = measured.ms;
      const page = measured.result;
      if (page.rows.length === 120) fullPages.push({ after, ms: measured.ms, rows: page.rows.length });
      const aliases = JSON.stringify(page.mappings);
      if (pages === 0) {
        mappingJSON = aliases;
        full.update(aliases + '\n');
      } else assert.equal(aliases, mappingJSON);
      for (const row of page.rows) {
        const logical = project(row.source, row, row.retrievedAt, Boolean(row.correction));
        expected.update(JSON.stringify(logical) + '\n');
        full.update(JSON.stringify(row) + '\n');
      }
      rows += page.rows.length;
      pages++;
      assert.ok(page.next === null || (page.rows.length > 0 && (after === null || page.next > after)), 'nonadvancing page');
      after = page.next;
      checkpoint('read-' + snapshot);
    } while (after !== null && pages < maxPages);
  });
  const representativePages = fullPages.length ? {
    first: fullPages[0], middle: fullPages[Math.floor(fullPages.length / 2)], deep: fullPages.at(-1)
  } : null;
  return { rows, pages, representativePages, firstPageMs, deepPageMs, lastCursor, sampled: after !== null, ms: measurement.ms, rowsPerSecond: rows * 1000 / measurement.ms,
    digest: expected.digest('hex'), fullDigest: full.digest('hex'),
    mappingCount: JSON.parse(mappingJSON).length };
}
function verifyView(actual, expected) {
  assert.deepEqual({ rows: actual.rows, digest: actual.digest }, expected);
}
function freeze(store, id, options, path, checkpoint) {
  checkpoint('freeze-' + id);
  const run = timed(() => store.freezeSnapshot(id, options));
  checkpoint('freeze-' + id);
  return { ms: run.ms, ...run.result, storage: storage(path) };
}

export function runStage(root, target, seed, checkpoint, { diagnostics = false, stressMappings = 0, batchRows = 120 } = {}) {
  const groups = workload(target, seed, stressMappings, batchRows);
  const data = join(root, 'data');
  const backup = join(root, 'backup');
  const restored = join(root, 'restored');
  mkdirSync(data);
  const store = openSyntheticHistoricalStore(data);
  try {
    const expected = Object.fromEntries(['initial', 'latest', 'as-of', 'late-as-of'].map(kind => [kind, expectedView(groups, kind)]));
    const counts = expectedCounts(groups);
    const parents = new Map();
    const samples = [];
    let imported = 0;
    let maxArtifactBytes = 0;
    const bulk = timed(() => {
      for (const group of groups) {
        for (const item of bulkBatches(group)) {
          checkpoint('bulk-import');
          const { ms, result } = timed(() => store.importBatch(item.manifest, item.rows));
          assert.equal(result.replayed, false);
          if (!parents.has(group.provider)) parents.set(group.provider, result.revisions.slice(0, 8));
          imported += item.rows.length;
          maxArtifactBytes = Math.max(maxArtifactBytes, item.manifest.bytes.length);
          samples.push(ms);
        }
      }
    });
    checkpoint('bulk-complete');
    assert.equal(imported, target);
    const initialStorage = storage(data);
    const initialSnapshot = freeze(store, 'initial', {}, data, checkpoint);
    const firstPageBefore = JSON.stringify(store.readSnapshot('initial', { limit: 1 }));
    const update = timed(() => {
      for (const group of groups) {
        const item = correctionBatch(group, parents.get(group.provider));
        const result = store.importBatch(item.manifest, item.rows);
        assert.equal(result.replayed, false);
        maxArtifactBytes = Math.max(maxArtifactBytes, item.manifest.bytes.length);
      }
    });
    const updatedStorage = storage(data);
    const latestSnapshot = freeze(store, 'latest', {}, data, checkpoint);
    const asOfSnapshot = freeze(store, 'as-of', { asOf: cutoff }, data, checkpoint);
    const lateAsOfSnapshot = freeze(store, 'late-as-of', { asOf: laterCutoff }, data, checkpoint);
    const latest = readView(store, 'latest', checkpoint);
    verifyView(latest, expected.latest);
    let readbackTrials;
    let artifactCounts;
    let paginationPlans;
    if (diagnostics) {
      const repeated = readView(store, 'latest', checkpoint);
      assert.equal(repeated.fullDigest, latest.fullDigest);
      readbackTrials = [latest, repeated];
      const deep = latest.representativePages?.deep.after ?? latest.lastCursor;
      paginationPlans = {
        actualFirstPage: capturePageQuery(store, { limit: 120 }),
        actualDeepPage: capturePageQuery(store, { after: deep, limit: 120 }),
        actualFilteredDeepPage: capturePageQuery(store, { after: deep, provider: groups[0].provider, limit: 120 })
      };
      artifactCounts = {
        first: artifactWork(() => store.readSnapshot('latest', { limit: 120 })).counts,
        deep: artifactWork(() => store.readSnapshot('latest', { after: latest.lastCursor, limit: 120 })).counts,
        mappings: artifactWork(() => store.readSnapshot('latest', { after: '~', limit: 1 })).counts
      };
    }
    const asOf = readView(store, 'as-of', checkpoint, 1);
    verifyView(asOf, expectedView(groups, 'as-of', 120));
    const firstPageAfter = JSON.stringify(store.readSnapshot('initial', { limit: 1 }));
    assert.equal(firstPageAfter, firstPageBefore);
    const initial = readView(store, 'initial', checkpoint, 1);
    verifyView(initial, expectedView(groups, 'initial', 120));
    for (const view of [initial, latest, asOf]) assert.equal(view.mappingCount, counts.mappings);
    assert.equal(initialSnapshot.conflicts + latestSnapshot.conflicts + asOfSnapshot.conflicts + lateAsOfSnapshot.conflicts, 0);
    const mappingSamples = [];
    let mappingBytes = 0;
    for (let i = 0; i < 5; i++) {
      const measured = timed(() => store.readSnapshot('latest', { after: '~', limit: 1 }));
      assert.equal(measured.result.rows.length, 0);
      assert.equal(measured.result.mappings.length, counts.mappings);
      mappingBytes = Buffer.byteLength(JSON.stringify(measured.result.mappings));
      mappingSamples.push(measured.ms);
    }
    checkpoint('integrity');
    const integrityTrials = Array.from({ length: diagnostics ? 3 : 1 }, () => {
      checkpoint('integrity');
      const run = timed(() => store.verifyIntegrity());
      assert.equal(run.result.artifacts, counts.artifacts);
      return run.ms;
    });
    // Reproduce an abandoned, unreferenced stage file in this benchmark's own directory.
    writeFileSync(join(data, 'artifacts', 'stage-' + randomUUID()), 'synthetic abandoned stage', { flag: 'wx' });
    checkpoint('recovery');
    const recovery = timed(() => store.recover());
    assert.deepEqual(recovery.result, { artifacts: counts.artifacts, removed: 1 });
    const inspection = plansAndCounts(data, paginationPlans);
    assert.deepEqual(inspection.counts, counts);
    assert.deepEqual(inspection.snapshotRows, Object.fromEntries(Object.entries(expected)
      .map(([name, view]) => [name, view.rows])));
    const persistent = storage(data);
    mkdirSync(backup);
    checkpoint('backup', persistent.total);
    const backedUp = timed(() => store.backup(backup));
    assert.equal(backedUp.result.artifacts, counts.artifacts);
    const backupBytes = byteSize(backup);
    checkpoint('restore', backupBytes);
    const restore = timed(() => {
      cpSync(backup, restored, { recursive: true, errorOnExist: true, force: false });
      const copy = openSyntheticHistoricalStore(restored);
      try {
        assert.equal(copy.verifyIntegrity().artifacts, counts.artifacts);
        const view = readView(copy, 'latest', checkpoint);
        assert.equal(view.fullDigest, latest.fullDigest);
        const restoredInspection = plansAndCounts(restored);
        assert.deepEqual(restoredInspection.counts, counts);
        assert.deepEqual(restoredInspection.snapshotRows, inspection.snapshotRows);
        return { rows: view.rows, asOfRows: restoredInspection.snapshotRows['as-of'], digest: view.fullDigest };
      } finally { copy.close(); }
    });
    checkpoint('stage-finished');
    return { target, seed, batchRows, ...inspection, maxArtifactBytes, excludedAsOfAppearances: target - inspection.snapshotRows['as-of'],
      quarantined: latestSnapshot.conflicts, import: { ms: bulk.ms, observationsPerSecond: target * 1000 / bulk.ms,
        batchLatency: latency(samples), storage: initialStorage }, incremental: { ms: update.ms,
        revisionCount: counts.corrections, storage: updatedStorage },
      snapshots: { initial: initialSnapshot, latest: latestSnapshot, asOf: asOfSnapshot, lateAsOf: lateAsOfSnapshot },
      readback: { initial, latest, asOf, initialFirstPageStable: true, trials: readbackTrials, artifactCounts },
      mappingReadback: { bytes: mappingBytes, ...latency(mappingSamples) }, integrityMs: integrityTrials[0], integrityTrials,
      recovery: { ms: recovery.ms, ...recovery.result }, persistent,
      bytesPerAppearance: persistent.total / target, bytesPerRevision: persistent.total / counts.revisions,
      backup: { ms: backedUp.ms, bytes: backupBytes }, restore: { ms: restore.ms, ...restore.result },
      ownedBytes: byteSize(root), peakRssBytes: rssBytes(), expected };
  } finally { store.close(); }
}
