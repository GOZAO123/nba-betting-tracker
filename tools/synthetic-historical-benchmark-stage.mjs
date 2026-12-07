import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, readdirSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { cutoffs as multiCutoffs, multiBulk, multiCorrectionBatch, multiCorrectionSubject,
  multiLifecycle, multiSubject, multiWorkload } from './synthetic-historical-multi-data.mjs';
import { multiExpectations } from './synthetic-historical-multi-expectations.mjs';
import { denseExpectations, verifyDenseView } from './synthetic-historical-dense-expectations.mjs';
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

function capturePageQuery(store, options, stream = 'legacy') {
  const prepare = DatabaseSync.prototype.prepare;
  let captured;
  try {
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      const table = stream === 'mapping' ? 'FROM snapshot_mapping sm' : 'FROM snapshot_revision sr JOIN revision r';
      if (!sql.includes(table) || !sql.includes('LIMIT ?')) return statement;
      return { all(...args) { captured = [sql, ...args]; return statement.all(...args); } };
    };
    if (stream === 'mapping') store.readSnapshotMappings('latest', options);
    else if (stream === 'appearance') store.readSnapshotAppearances('latest', options);
    else store.readSnapshot('latest', options);
    assert.ok(captured, 'Missing snapshot pagination SQL');
    return captured;
  } finally { DatabaseSync.prototype.prepare = prepare; }
}

function readView(store, snapshot, checkpoint, maxPages = Infinity, identify = false) {
  const expected = createHash('sha256');
  const full = createHash('sha256');
  let after = null;
  let rows = 0;
  let pages = 0;
  let mappingJSON;
  const identities = new Map();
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
        if (identify) {
          if (!identities.has(row.source)) identities.set(row.source, { athlete: new Set(), team: new Set(), game: new Set() });
          const namespace = identities.get(row.source);
          for (const kind of ['athlete', 'team', 'game']) namespace[kind].add(row[kind]);
        }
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
  let identityCoverage;
  if (identify) {
    const mappings = JSON.parse(mappingJSON);
    const unique = { athlete: new Set(), team: new Set(), game: new Set() };
    const canonical = { athlete: new Set(), team: new Set() };
    const providers = {};
    for (const [provider, ids] of identities) {
      const own = mappings.filter(mapping => mapping.provider === provider);
      providers[provider] = {};
      for (const kind of ['athlete', 'team', 'game']) {
        for (const native of ids[kind]) unique[kind].add(native);
        providers[provider][kind] = ids[kind].size;
        if (kind === 'game') continue;
        const aliases = own.filter(mapping => mapping.kind === kind);
        for (const alias of aliases) {
          assert.ok(ids[kind].has(alias.native), 'Mapping absent from observations');
          canonical[kind].add(alias.target);
        }
        providers[provider]['mapped-' + kind] = aliases.length;
      }
    }
    identityCoverage = { providers, unique: Object.fromEntries(Object.entries(unique).map(([k,v]) => [k,v.size])),
      canonicalAthletes: canonical.athlete.size, canonicalTeams: canonical.team.size,
      mappingEvidenceArtifacts: new Set(mappings.map(mapping => mapping.digest)).size };
  }
  return { rows, pages, identityCoverage, representativePages, firstPageMs, deepPageMs, lastCursor, sampled: after !== null, ms: measurement.ms, rowsPerSecond: rows * 1000 / measurement.ms,
    digest: expected.digest('hex'), fullDigest: full.digest('hex'),
    mappingCount: JSON.parse(mappingJSON).length };
}
// Compare equivalent canonical streams while timing each variant's complete validation.
export function readComparison(store, snapshot, checkpoint) {
  const started = performance.now();
  const research = typeof store.traverseVerifiedSnapshot === 'function';
  const appearances = createHash('sha256');
  const mappings = createHash('sha256');
  const logical = createHash('sha256');
  const fullPages = [];
  let mappingJSON;
  let mappingCount = 0;
  let appearancePages = 0;
  let mappingPages = 0;
  let validatedMappings = 0;
  let rows = 0;
  let after = null;
  let lastCursor = null;
  let partialMs = 0;
  let mappingMs = 0;
  let receipt;
  function consume(page, ms, cursor) {
    if (page.rows) {
      appearancePages++;
      if (page.rows.length === 120) fullPages.push({ after: cursor, ms, rows: 120 });
      partialMs += ms;
      for (const row of page.rows) {
        rows++;
        appearances.update(JSON.stringify(row) + '\n');
        logical.update(JSON.stringify(project(row.source, row, row.retrievedAt, Boolean(row.correction))) + '\n');
      }
    }
    if (page.mappings) {
      mappingPages++;
      validatedMappings += page.mappings.length;
      if (research || mappingJSON === undefined) {
        for (const mapping of page.mappings) mappings.update(JSON.stringify(mapping) + '\n');
        mappingCount += page.mappings.length;
        mappingJSON = JSON.stringify(page.mappings);
      } else assert.equal(JSON.stringify(page.mappings), mappingJSON);
      if (research) mappingMs += ms;
    }
    checkpoint('comparison-read-' + snapshot);
  }
  if (research) {
    const iterator = store.traverseVerifiedSnapshot(snapshot, { limit: 120 });
    for (;;) {
      const measured = timed(() => iterator.next());
      const { done, value } = measured.result;
      if (done) { receipt = value; break; }
      consume(value, measured.ms, after);
      if (value.rows) { lastCursor = after; after = value.next; }
    }
  } else {
    do {
      const cursor = after;
      const measured = timed(() => store.readSnapshot(snapshot, { after, limit: 120 }));
      consume(measured.result, measured.ms, cursor);
      lastCursor = after;
      after = measured.result.next;
    } while (after !== null);
  }
  const appearanceDigest = appearances.digest('hex');
  const mappingDigest = mappings.digest('hex');
  if (research) {
    assert.equal(receipt?.kind, 'complete-verified-snapshot-traversal');
    assert.equal(receipt.snapshotId, snapshot);
    assert.equal(receipt.provider, null);
    assert.deepEqual(receipt.appearances, { count: rows, digest: appearanceDigest });
    assert.deepEqual(receipt.mappings, { count: mappingCount, digest: mappingDigest });
  }
  const ms = performance.now() - started;
  return { rows, receipt, pages: appearancePages, mappingPages, validatedMappings, mappingCount, research,
    appearanceDigest, mappingDigest, digest: logical.digest('hex'),
    fullDigest: createHash('sha256').update(appearanceDigest + mappingDigest).digest('hex'),
    partialMs: research ? partialMs : null, mappingMs: research ? mappingMs : null,
    ms, rowsPerSecond: rows * 1000 / ms, lastCursor, representativePages: {
      first: fullPages[0], middle: fullPages[Math.floor(fullPages.length / 2)], deep: fullPages.at(-1)
    } };
}

function verifyView(actual, expected) {
  assert.deepEqual({ rows: actual.rows, digest: actual.digest }, expected);
}
function freeze(store, id, options, path, checkpoint) {
  checkpoint('freeze-' + id);
  const run = timed(() => store.freezeSnapshot(id, options));
  checkpoint('freeze-' + id, 0, { ms: run.ms, ...run.result });
  return { ms: run.ms, ...run.result, storage: storage(path) };
}

export function runStage(root, target, seed, checkpoint, { diagnostics = false, stressMappings = 0, batchRows = 120, lifecycle = 0 } = {}) {
  const multi = lifecycle === multiLifecycle;
  const denseFull = lifecycle === 6 || multi;
  const identityDensity = [2, 3, 5, 6].includes(lifecycle);
  const comparison = lifecycle >= 4;
  const fullViews = lifecycle === 1;
  const groups = multi ? multiWorkload(target, seed) : workload(target, seed, stressMappings, batchRows, identityDensity);
  const data = join(root, 'data');
  const backup = join(root, 'backup');
  const restored = join(root, 'restored');
  mkdirSync(data);
  const store = openSyntheticHistoricalStore(data);
  try {
    const multiExpected = multi ? multiExpectations(target, seed, () => checkpoint('independent-expectations')) : null;
    const names = ['initial', 'latest', 'as-of', 'late-as-of'];
    const expected = Object.fromEntries(names.map(id => {
      if (!multi) return [id, expectedView(groups, id)];
      const { rows, digest } = multiExpected.views[id];
      return [id, { rows, digest }];
    }));
    const counts = multi ? multiExpected.counts : expectedCounts(groups);
    const dense = multi ? multiExpected : denseFull ? denseExpectations(groups) : null;
    const complete = (archive, id, label, reference) => {
      const view = readComparison(archive, id, checkpoint);
      const { rows, mappingCount, appearanceDigest, mappingDigest } = dense.views[id];
      verifyDenseView(id, view, expected[id], { rows, mappingCount, appearanceDigest, mappingDigest });
      if (multi) assert.deepEqual(view.receipt, multiExpected.views[id].receipt);
      if (reference) assert.deepEqual(view.receipt, reference.receipt);
      checkpoint(label, 0, view);
      return view;
    };
    const parents = new Map();
    const observed = new Set();
    let replayInput;
    const samples = [];
    let imported = 0;
    let maxArtifactBytes = 0;
    const bulk = timed(() => {
      for (const group of groups) {
        for (const item of (multi ? multiBulk(group, observed) : bulkBatches(group))) {
          checkpoint('bulk-import');
          const { ms, result } = timed(() => store.importBatch(item.manifest, item.rows));
          assert.equal(result.replayed, false);
          if (lifecycle && !replayInput) replayInput = { item, revisions: result.revisions };
          if (multi) {
            for (const [i, row] of item.rows.entries()) {
              if (multiCorrectionSubject(group, row)) parents.set(multiSubject(group.provider, row), result.revisions[i]);
            }
          } else if (!parents.has(group.provider)) parents.set(group.provider, result.revisions.slice(0, 8));
          imported += item.rows.length;
          maxArtifactBytes = Math.max(maxArtifactBytes, item.manifest.bytes.length);
          samples.push(ms);
        }
      }
    });
    checkpoint('bulk-complete', 0, { ms: bulk.ms, imported });
    assert.equal(imported, target);
    let replay;
    if (replayInput) {
      const readCursors = () => {
        const db = new DatabaseSync(join(data, 'history.sqlite'), { readOnly: true });
        try { return db.prepare('SELECT * FROM cursor ORDER BY provider,stream').all(); } finally { db.close(); }
      };
      const before = readCursors();
      const { item, revisions } = replayInput;
      const run = timed(() => store.importBatch(item.manifest, item.rows));
      assert.deepEqual(run.result, { replayed: true, revisions });
      assert.deepEqual(readCursors(), before);
      replay = { ms: run.ms, cursorUnchanged: true };
      checkpoint('replay-complete', 0, replay);
    }
    const initialStorage = storage(data);
    const initialSnapshot = freeze(store, 'initial', {}, data, checkpoint);
    const frozenBefore = denseFull ? complete(store, 'initial', 'initial-before-complete') : fullViews ? readView(store, 'initial', checkpoint) : null;
    if (frozenBefore) verifyView(frozenBefore, expected.initial);
    const firstPageReader = denseFull ? store.readSnapshotAppearances : store.readSnapshot;
    const firstPageBefore = JSON.stringify(firstPageReader('initial', { limit: 1 }));
    if (multi) {
      assert.equal(parents.size, counts.corrections);
      for (const { subject, parent } of multiExpected.correctionLineage) assert.equal(parents.get(JSON.stringify(subject)), parent);
    }
    let admittedCorrections = 0;
    const expectedRevisions = new Map(multiExpected?.correctionLineage.map(row => [JSON.stringify(row.subject), row.revision]));
    const update = timed(() => {
      for (const group of groups) {
        const item = multi ? multiCorrectionBatch(group, parents) : correctionBatch(group, parents.get(group.provider));
        const result = store.importBatch(item.manifest, item.rows);
        assert.equal(result.replayed, false);
        if (multi) assert.deepEqual(result.revisions, item.rows.map(row => expectedRevisions.get(multiSubject(group.provider, row))));
        admittedCorrections += result.revisions.length;
        maxArtifactBytes = Math.max(maxArtifactBytes, item.manifest.bytes.length);
      }
    });
    assert.equal(admittedCorrections, counts.corrections);
    if (lifecycle) checkpoint('corrections-complete', 0, { ms: update.ms, revisions: counts.corrections });
    const updatedStorage = storage(data);
    const latestSnapshot = freeze(store, 'latest', {}, data, checkpoint);
    const asOfSnapshot = freeze(store, 'as-of', { asOf: multi ? multiCutoffs['as-of'] : cutoff }, data, checkpoint);
    const lateAsOfSnapshot = freeze(store, 'late-as-of', { asOf: multi ? multiCutoffs['late-as-of'] : laterCutoff }, data, checkpoint);
    const latest = denseFull ? complete(store, 'latest', 'original-latest-complete') : comparison ? readComparison(store, 'latest', checkpoint) :
      readView(store, 'latest', checkpoint, Infinity, Boolean(lifecycle));
    if (lifecycle) checkpoint('latest-read-complete', 0, latest);
    if (identityDensity && !comparison) {
      assert.equal(latest.identityCoverage.canonicalAthletes, 600);
      assert.equal(latest.identityCoverage.canonicalTeams, 30);
      for (const provider of Object.values(latest.identityCoverage.providers)) {
        assert.equal(provider.athlete, 600);
        assert.equal(provider.team, 30);
        assert.equal(provider['mapped-athlete'], 600);
        assert.equal(provider['mapped-team'], 30);
      }
    }
    verifyView(latest, expected.latest);
    let readbackTrials;
    let artifactCounts;
    let paginationPlans;
    if (diagnostics) {
      if (!lifecycle) {
        const repeated = readView(store, 'latest', checkpoint);
        assert.equal(repeated.fullDigest, latest.fullDigest);
        readbackTrials = [latest, repeated];
      } else if (comparison && !denseFull) {
        const repeated = readComparison(store, 'latest', checkpoint);
        assert.equal(repeated.fullDigest, latest.fullDigest);
        readbackTrials = [latest, repeated];
      } else readbackTrials = [latest];
      const deep = latest.representativePages?.deep.after ?? latest.lastCursor;
      paginationPlans = {
        actualFirstPage: capturePageQuery(store, { limit: 120 }),
        actualDeepPage: capturePageQuery(store, { after: deep, limit: 120 }),
        actualFilteredDeepPage: capturePageQuery(store, { after: deep, provider: groups[0].provider, limit: 120 })
      };
      if (latest.research) {
        const nextMapping = store.readSnapshotMappings('latest', { limit: 1 }).next;
        paginationPlans.actualMappingSeek = capturePageQuery(store, { after: nextMapping, limit: 120 }, 'mapping');
        const nextProviderMapping = store.readSnapshotMappings('latest', { limit: 1, provider: groups[0].provider }).next;
        paginationPlans.actualFilteredMappingSeek = capturePageQuery(store,
          { after: nextProviderMapping, limit: 120, provider: groups[0].provider }, 'mapping');
      }
      const pageReader = latest.research ? store.readSnapshotAppearances : store.readSnapshot;
      artifactCounts = {
        first: artifactWork(() => pageReader('latest', { limit: 120 })).counts,
        middle: artifactWork(() => pageReader('latest', { after: latest.representativePages?.middle.after ?? null, limit: 120 })).counts,
        deep: artifactWork(() => pageReader('latest', { after: deep, limit: 120 })).counts,
        mappings: artifactWork(() => latest.research ? store.readSnapshotMappings('latest', { limit: 120 }) :
          store.readSnapshot('latest', { after: '~', limit: 1 })).counts
      };
    }
    const asOf = denseFull ? complete(store, 'as-of', 'original-as-of-complete') : readView(store, 'as-of', checkpoint, fullViews ? Infinity : 1);
    verifyView(asOf, (fullViews || denseFull) ? expected['as-of'] : expectedView(groups, 'as-of', 120));
    const firstPageAfter = JSON.stringify(firstPageReader('initial', { limit: 1 }));
    assert.equal(firstPageAfter, firstPageBefore);
    const initial = denseFull ? complete(store, 'initial', 'original-initial-complete', frozenBefore) : readView(store, 'initial', checkpoint, fullViews ? Infinity : 1);
    verifyView(initial, (fullViews || denseFull) ? expected.initial : expectedView(groups, 'initial', 120));
    if (frozenBefore) assert.equal(initial.fullDigest, frozenBefore.fullDigest);
    const lateAsOf = denseFull ? complete(store, 'late-as-of', 'original-late-as-of-complete') : lifecycle ? readView(store, 'late-as-of', checkpoint, fullViews ? Infinity : 1) : null;
    if (lateAsOf) verifyView(lateAsOf, (fullViews || denseFull) ? expected['late-as-of'] : expectedView(groups, 'late-as-of', 120));
    if (lifecycle) checkpoint('frozen-reads-complete', 0, { initial, asOf, lateAsOf });
    if (!multi) for (const view of [initial, latest, asOf]) assert.equal(view.mappingCount, counts.mappings);
    assert.equal(initialSnapshot.conflicts + latestSnapshot.conflicts + asOfSnapshot.conflicts + lateAsOfSnapshot.conflicts, 0);
    const mappingSamples = [];
    let mappingBytes = 0;
    for (let i = 0; i < 5; i++) {
      const measured = timed(() => denseFull ? store.readSnapshotMappings('latest', { limit: 120 }) :
        store.readSnapshot('latest', { after: '~', limit: 1 }));
      if (!denseFull) assert.equal(measured.result.rows.length, 0);
      assert.equal(measured.result.mappings.length, denseFull ? 120 : counts.mappings);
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
    if (lifecycle) checkpoint('integrity-complete', 0, { integrityTrials });
    // Reproduce an abandoned, unreferenced stage file in this benchmark's own directory.
    writeFileSync(join(data, 'artifacts', 'stage-' + randomUUID()), 'synthetic abandoned stage', { flag: 'wx' });
    checkpoint('recovery');
    const recovery = timed(() => store.recover());
    assert.deepEqual(recovery.result, { artifacts: counts.artifacts, removed: 1 });
    if (lifecycle) checkpoint('recovery-complete', 0, recovery);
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
    if (lifecycle) checkpoint('backup-complete', 0, { ms: backedUp.ms, bytes: backupBytes });
    checkpoint('restore', backupBytes);
    const restore = timed(() => {
      cpSync(backup, restored, { recursive: true, errorOnExist: true, force: false });
      const copy = openSyntheticHistoricalStore(restored);
      try {
        const restoredIntegrity = timed(() => copy.verifyIntegrity());
        assert.equal(restoredIntegrity.result.artifacts, counts.artifacts);
        if (denseFull) checkpoint('restored-integrity-complete', 0, { ms: restoredIntegrity.ms });
        const view = denseFull ? complete(copy, 'latest', 'restored-latest-complete', latest) : comparison ? readComparison(copy, 'latest', checkpoint) : readView(copy, 'latest', checkpoint);
        assert.equal(view.fullDigest, latest.fullDigest);
        const restoredInspection = plansAndCounts(restored);
        assert.deepEqual(restoredInspection.counts, counts);
        assert.deepEqual(restoredInspection.snapshotRows, inspection.snapshotRows);
        const frozenDigests = { latest: view.fullDigest };
        const views = { latest: view };
        if (lifecycle) {
          for (const [id, original] of [['initial', initial], ['as-of', asOf], ['late-as-of', lateAsOf]]) {
            const restored = denseFull ? complete(copy, id, 'restored-' + id + '-complete', original) :
              readView(copy, id, checkpoint, fullViews ? Infinity : 1);
            views[id] = restored;
            assert.equal(restored.fullDigest, original.fullDigest);
            frozenDigests[id] = restored.fullDigest;
          }
        }
        return { rows: view.rows, asOfRows: restoredInspection.snapshotRows['as-of'], digest: view.fullDigest, appearanceDigest: view.appearanceDigest, mappingDigest: view.mappingDigest, frozenDigests,
          ...(denseFull && { views, integrityMs: restoredIntegrity.ms }) };
      } finally { copy.close(); }
    });
    checkpoint('stage-finished', 0, lifecycle ? { restoreMs: restore.ms, ...restore.result } : undefined);
    return { ...(denseFull && { lifecycle: multi ? 'multi-season-full' : 'dense-full',
        ...(multi ? { multiCoverage: multiExpected.coverage } : { dense }), initialBeforeCorrections: frozenBefore }), target, seed, batchRows, ...inspection, maxArtifactBytes, excludedAsOfAppearances: target - inspection.snapshotRows['as-of'],
      quarantined: latestSnapshot.conflicts, import: { ms: bulk.ms, observationsPerSecond: target * 1000 / bulk.ms,
        batchLatency: latency(samples), storage: initialStorage }, incremental: { ms: update.ms,
        revisionCount: counts.corrections, storage: updatedStorage },
      snapshots: { initial: initialSnapshot, latest: latestSnapshot, asOf: asOfSnapshot, lateAsOf: lateAsOfSnapshot },
      replay, readback: { initial, latest, asOf, lateAsOf, initialFirstPageStable: true,
        initialFullStable: Boolean(frozenBefore), trials: readbackTrials, artifactCounts },
      mappingReadback: { bytes: mappingBytes, ...latency(mappingSamples) }, integrityMs: integrityTrials[0], integrityTrials,
      recovery: { ms: recovery.ms, ...recovery.result }, persistent,
      bytesPerAppearance: persistent.total / target, bytesPerRevision: persistent.total / counts.revisions,
      backup: { ms: backedUp.ms, bytes: backupBytes }, restore: { ms: restore.ms, ...restore.result },
      ownedBytes: byteSize(root), peakRssBytes: rssBytes(), expected };
  } finally { store.close(); }
}
