import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openSyntheticHistoricalStore } from '../tools/synthetic-historical-store.mjs';
import { bulkBatches, workload } from '../tools/synthetic-historical-benchmark-data.mjs';
import { batch, correction } from './fixtures/synthetic-historical-fixture.mjs';

const original = execFileSync('git', ['cat-file', 'blob', '5989dcecf45a3da52782e6bf429b572e6c4c256c']);
assert.equal(createHash('sha256').update(original).digest('hex'),
  '3ff339d026bba695baf17bc21435e36c3737c80057bcc78c199d57535ff9f6c9');
const { openSyntheticHistoricalStore: openLegacy } = await import('data:text/javascript;base64,' + original.toString('base64'));

const indexes = [
  ['batch_digest_lookup', 'batch', 'digest'],
  ['mapping_batch_lookup', 'mapping', 'batch_id'],
  ['revision_batch_lookup', 'revision', 'batch_id']
];
function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'nba-indexed-integrity-test-'));
  const close = [];
  t.after(() => {
    try { for (const handle of close.reverse()) handle.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return { root, open(factory = openSyntheticHistoricalStore) {
    const store = factory(root);
    close.push(store);
    return store;
  }, release(store) {
    store.close();
    close.splice(close.indexOf(store), 1);
  } };
}
function inspect(root, action) {
  const db = new DatabaseSync(join(root, 'history.sqlite'));
  try { return action(db); } finally { db.close(); }
}
function indexRows(root) {
  return inspect(root, db => db.prepare(`SELECT name,tbl_name,sql FROM sqlite_schema
    WHERE name IN ('batch_digest_lookup','mapping_batch_lookup','revision_batch_lookup')
    ORDER BY name`).all().map(row => Object.values(row)));
}
const expectedIndexes = indexes.map(([name, table, column]) => [name, table, `CREATE INDEX ${name} ON ${table}(${column})`]);
function importFixture(store, fixture = batch()) {
  return store.importBatch(fixture.manifest, fixture.rows);
}
function rowDigest(root) {
  return inspect(root, db => {
    const hash = createHash('sha256');
    for (const table of ['artifact','batch','delivery','cursor','revision','mapping','snapshot','snapshot_revision','snapshot_mapping']) {
      hash.update(JSON.stringify(db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()));
    }
    return hash.digest('hex');
  });
}
function collect(store, snapshot, options = {}) {
  const pages = [];
  let after = options.after ?? null;
  do {
    const page = store.readSnapshot(snapshot, { ...options, after });
    pages.push(page);
    after = page.next;
  } while (after !== null);
  return pages;
}
function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

test('fresh synthetic-v2 database gets exact indexes and repeated initialization is idempotent', t => {
  const scratchDb = scratch(t);
  const a = scratchDb.open();
  assert.deepEqual(indexRows(scratchDb.root), expectedIndexes);
  const before = rowDigest(scratchDb.root);
  scratchDb.release(a);
  scratchDb.open();
  assert.deepEqual(indexRows(scratchDb.root), expectedIndexes);
  assert.equal(rowDigest(scratchDb.root), before);
  inspect(scratchDb.root, db => assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2));
});

test('actual published v2 database upgrades without changing rows or any frozen result', t => {
  const fixture = scratch(t);
  const legacy = fixture.open(openLegacy);
  for (const group of workload(250, 770067, 18)) {
    for (const item of bulkBatches(group)) importFixture(legacy, item);
  }
  legacy.freezeSnapshot('one');
  const snapshots = [
    { limit: 1 }, { limit: 19 }, { limit: 120 }, { limit: 120, provider: 'synthetic-bench-b' },
    { limit: 120, provider: 'synthetic-absent' }, { limit: 120, after: '["synthetic-bench-a","0000000","0010x"]' },
    { limit: 120, after: '~' }
  ];
  const before = snapshots.map(options => collect(legacy, 'one', options));
  assert.equal(before[0].length, 250);
  assert.equal(before[2].length, 3);
  assert.equal(before[2].at(-1).next, null);
  assert.equal(before[4][0].rows.length, 0);
  assert.equal(before[6][0].rows.length, 0);
  assert.ok(before[5][0].rows[0].athlete.startsWith('0'));
  assert.ok(before[2][0].mappings.some(m => m.provider === 'synthetic-bench-a' && m.target === 'shared-0000'));
  assert.ok(before[2][0].mappings.some(m => m.provider === 'synthetic-bench-b' && m.target === 'shared-0000'));
  const baselineRows = rowDigest(fixture.root);
  assert.deepEqual(indexRows(fixture.root), []);
  fixture.release(legacy);
  const updated = fixture.open();
  const after = snapshots.map(options => collect(updated, 'one', options));
  assert.deepEqual(after, before);
  assert.equal(digest(after), digest(before));
  assert.equal(rowDigest(fixture.root), baselineRows);
  assert.deepEqual(indexRows(fixture.root), expectedIndexes);
  assert.equal(updated.verifyIntegrity().artifacts, 4);
  const older = fixture.open(openLegacy);
  assert.deepEqual(older.readSnapshot('one', { limit: 120 }), updated.readSnapshot('one', { limit: 120 }));
});

test('frozen baseline snapshot and correction survive index upgrade and backup restore', t => {
  const fixture = scratch(t);
  const legacy = fixture.open(openLegacy);
  const [parent] = importFixture(legacy).revisions;
  legacy.freezeSnapshot('early');
  importFixture(legacy, correction(parent));
  legacy.freezeSnapshot('corrected');
  const early = digest(legacy.readSnapshot('early'));
  const corrected = digest(legacy.readSnapshot('corrected'));
  assert.notEqual(early, corrected);
  fixture.release(legacy);
  const updated = fixture.open();
  assert.equal(digest(updated.readSnapshot('early')), early);
  assert.equal(digest(updated.readSnapshot('corrected')), corrected);
  const backup = scratch(t);
  updated.backup(backup.root);
  const restored = backup.open();
  assert.deepEqual(indexRows(backup.root), expectedIndexes);
  assert.equal(digest(restored.readSnapshot('corrected')), corrected);
  assert.equal(digest(restored.readSnapshot('early')), early);
});

test('unsupported identities, unknown schema objects and incompatible or partial indexes fail closed', async t => {
  for (const change of [
    'PRAGMA application_id=1', 'PRAGMA user_version=1', 'CREATE TABLE unexpected(x)',
    'CREATE INDEX arbitrary ON batch(id)', 'CREATE INDEX batch_digest_lookup ON batch(id)',
    'CREATE INDEX batch_digest_lookup ON batch(digest)'
  ]) {
    await t.test(change, sub => {
      const fixture = scratch(sub);
      const legacy = fixture.open(openLegacy);
      importFixture(legacy);
      fixture.release(legacy);
      inspect(fixture.root, db => db.exec(change));
      const prior = indexRows(fixture.root);
      assert.throws(() => fixture.open(), /unsupported (synthetic )?database/);
      assert.deepEqual(indexRows(fixture.root), prior);
    });
  }
});

test('index initialization rolls back completely after the first DDL statement fails externally', t => {
  const fixture = scratch(t);
  const legacy = fixture.open(openLegacy);
  importFixture(legacy);
  legacy.freezeSnapshot('one');
  fixture.release(legacy);
  const before = rowDigest(fixture.root);
  const exec = DatabaseSync.prototype.exec;
  try {
    DatabaseSync.prototype.exec = function (sql) {
      if (sql.includes('CREATE INDEX batch_digest_lookup') && this.prepare('PRAGMA database_list').get().file) {
        exec.call(this, 'CREATE INDEX batch_digest_lookup ON batch(digest)');
        throw new Error('injected additive DDL interruption');
      }
      return exec.call(this, sql);
    };
    assert.throws(() => fixture.open(), /injected additive DDL interruption/);
  } finally { DatabaseSync.prototype.exec = exec; }
  assert.deepEqual(indexRows(fixture.root), []);
  assert.equal(rowDigest(fixture.root), before);
  fixture.open();
  assert.deepEqual(indexRows(fixture.root), expectedIndexes);
  assert.equal(rowDigest(fixture.root), before);
});

test('shared digest, childless batch references and corrupt originals are still verified', t => {
  const fixture = scratch(t);
  const store = fixture.open();
  const first = batch();
  importFixture(store, first);
  const second = batch({ batchId: 'again', previousCursor: 'batch1' });
  assert.equal(first.manifest.digest, second.manifest.digest);
  importFixture(store, second);
  const orphan = inspect(fixture.root, db => {
    assert.equal(db.prepare('SELECT count(*) AS n FROM batch').get().n, 2);
    assert.equal(db.prepare('SELECT count(*) AS n FROM revision WHERE batch_id=?').get('again').n, 0);
    // Retain a distinct valid synthetic artifact with no matching revision or mapping rows.
    const orphan = batch({ extra: { synthetic: { purpose: 'integrity-only' } } });
    db.prepare('INSERT INTO artifact VALUES(?,?)').run(orphan.manifest.digest, orphan.manifest.bytes.length);
    return orphan;
  });
  const orphanPath = join(fixture.root, 'artifacts', orphan.manifest.digest);
  writeFileSync(orphanPath, orphan.manifest.bytes, { flag: 'wx' });
  assert.equal(store.verifyIntegrity().artifacts, 2);
  writeFileSync(orphanPath, Buffer.alloc(orphan.manifest.bytes.length));
  assert.throws(() => store.verifyIntegrity(), /artifact integrity/);
  writeFileSync(orphanPath, orphan.manifest.bytes);
  unlinkSync(join(fixture.root, 'artifacts', first.manifest.digest));
  assert.throws(() => store.verifyIntegrity(), /missing/);
});

test('indexed verification still rejects inconsistent correction ancestry', t => {
  const fixture = scratch(t);
  const store = fixture.open();
  const [parent] = importFixture(store).revisions;
  const [child] = importFixture(store, correction(parent)).revisions;
  inspect(fixture.root, db => {
    db.exec('DROP TRIGGER revision_no_UPDATE');
    db.prepare('UPDATE revision SET parent=NULL WHERE id=?').run(child);
  });
  assert.throws(() => store.verifyIntegrity(), /stored revision identity or body mismatch/);
});

test('actual plans drive integrity by digest and batch and later page reads by subject', t => {
  const fixture = scratch(t);
  const store = fixture.open();
  const group = workload(250, 770067)[0];
  for (const input of bulkBatches(group)) importFixture(store, input);
  store.freezeSnapshot('one');
  const after = store.readSnapshot('one', { limit: 20 }).next;
  const db = new DatabaseSync(join(fixture.root, 'history.sqlite'), { readOnly: true });
  const prepare = DatabaseSync.prototype.prepare;
  const plans = [];
  try {
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (this === db) return statement;
      function plan(args) {
        plans.push(prepare.call(db, 'EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => row.detail));
      }
      if (sql.includes('FROM snapshot_revision sr JOIN revision')) {
        return { all(...args) { plan(args); return statement.all(...args); } };
      }
      if (sql.includes('WHERE b.digest=?')) {
        return { iterate(...args) { plan(args); return statement.iterate(...args); } };
      }
      return statement;
    };
    store.readSnapshot('one', { after, limit: 20 });
    store.readSnapshot('one', { after, limit: 20, provider: group.provider });
    store.verifyIntegrity();
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    db.close();
  }
  for (const plan of plans.slice(0, 2)) assert.match(plan.join(' '), /snapshot_id=\? AND subject>\?/);
  assert.ok(plans.some(plan => /batch_digest_lookup.*revision_batch_lookup/.test(plan.join(' '))));
  assert.ok(plans.some(plan => /batch_digest_lookup.*mapping_batch_lookup/.test(plan.join(' '))));
});
