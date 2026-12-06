import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openSyntheticHistoricalStore } from '../tools/synthetic-historical-store.mjs';
import { artifactWork } from '../tools/synthetic-historical-benchmark-probe.mjs';
import { appearance, batch, correction } from './fixtures/synthetic-historical-fixture.mjs';

const work = n => ({ reads: n, hashes: n, parses: n });
const digestOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'nba-artifact-reuse-test-'));
  const store = openSyntheticHistoricalStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store,
    importFixture(input) { return store.importBatch(input.manifest, input.rows); } };
}
function shared() {
  return batch({ rows: [appearance(), appearance({ athlete: '0003', locator: 'row2' })],
    mappings: [{ kind: 'athlete', native: '0002', target: 'alias', locator: 'map1' }] });
}
function edit(root, action) {
  const db = new DatabaseSync(join(root, 'history.sqlite'));
  try { action(db); } finally { db.close(); }
}

test('shared appearances and mappings read, hash and parse exactly once per invocation', t => {
  const { store, importFixture } = setup(t);
  const input = shared();
  const imported = importFixture(input);
  store.freezeSnapshot('one');
  const first = artifactWork(() => store.readSnapshot('one'));
  const second = artifactWork(() => store.readSnapshot('one'));
  assert.deepEqual(first.counts, work(1));
  assert.deepEqual(second, first);
  const expected = input.rows.map(row => {
    const { game, athlete, ...fields } = row;
    return { source: input.manifest.provider, game, athlete,
      revision: imported.revisions[input.rows.indexOf(row)], digest: input.manifest.digest,
      retrievedAt: input.manifest.receivedAt, ...fields };
  });
  assert.deepEqual(first.result, { kind: input.manifest.contract, rows: expected,
    mappings: input.manifest.mappings.map(mapping => Object.assign(Object.create(null), mapping, {
      provider: input.manifest.provider, digest: input.manifest.digest })), next: null });
});

for (const failure of ['corruption', 'deletion']) {
  test('a completed call does not hide later artifact ' + failure, t => {
    const { root, store, importFixture } = setup(t);
    const input = shared();
    importFixture(input);
    store.freezeSnapshot('one');
    assert.equal(store.readSnapshot('one').rows.length, 2);
    const path = join(root, 'artifacts', input.manifest.digest);
    if (failure === 'deletion') unlinkSync(path);
    else writeFileSync(path, Buffer.alloc(input.manifest.bytes.length, 42));
    assert.throws(() => store.readSnapshot('one'), /missing|artifact integrity/);
  });
}

test('mapping-only pages detect corruption and preserve their empty appearance contract', t => {
  const { root, store, importFixture } = setup(t);
  const input = shared();
  importFixture(input);
  store.freezeSnapshot('one');
  assert.equal(artifactWork(() => store.readSnapshot('one', { after: '~' })).counts.reads, 1);
  assert.deepEqual(store.readSnapshot('one', { after: '~' }).rows, []);
  writeFileSync(join(root, 'artifacts', input.manifest.digest), Buffer.alloc(input.manifest.bytes.length));
  assert.throws(() => store.readSnapshot('one', { after: '~' }), /artifact integrity/);
});

test('tampered normalized content fails the entire page even after a valid shared row', t => {
  const { root, store, importFixture } = setup(t);
  const [first, second] = importFixture(shared()).revisions;
  store.freezeSnapshot('one');
  edit(root, db => {
    db.exec('DROP TRIGGER revision_no_UPDATE');
    const body = JSON.parse(db.prepare('SELECT body FROM revision WHERE id=?').get(second).body);
    body.stats.PTS = 99;
    db.prepare('UPDATE revision SET body=? WHERE id=?').run(JSON.stringify(body), second);
  });
  const result = artifactWork(() => {
    assert.equal(store.readSnapshot('one', { limit: 1 }).rows[0].revision, first);
    assert.throws(() => store.readSnapshot('one'), /source-to-normalized mismatch/);
  });
  assert.deepEqual(result.counts, work(2));
});

test('shared mapping records still undergo full correspondence validation', t => {
  const { root, store, importFixture } = setup(t);
  const input = shared();
  importFixture(input);
  store.freezeSnapshot('one');
  edit(root, db => {
    db.exec('DROP TRIGGER mapping_no_UPDATE');
    db.exec("UPDATE mapping SET target='wrong'");
  });
  const result = artifactWork(() => assert.throws(() => store.readSnapshot('one'), /unbound mapping evidence/));
  assert.deepEqual(result.counts, work(1));
});

test('inconsistent sizes fail closed and the next call independently reverifies after exception', t => {
  const { store, importFixture } = setup(t);
  importFixture(shared());
  store.freezeSnapshot('one');
  const real = DatabaseSync.prototype.prepare;
  let lookups = 0;
  try {
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = real.call(this, sql);
      if (sql !== 'SELECT size FROM artifact WHERE digest=?') return statement;
      return { get(digest) {
        const { size } = statement.get(digest);
        return { size: size + Number(++lookups === 2) };
      } };
    };
    const failed = artifactWork(() => assert.throws(() => store.readSnapshot('one'), /inconsistent stored artifact metadata/));
    assert.deepEqual(failed.counts, work(1));
  } finally { DatabaseSync.prototype.prepare = real; }
  const good = artifactWork(() => store.readSnapshot('one'));
  assert.deepEqual(good.counts, work(1));
  assert.equal(good.result.rows.length, 2);
});

function useMany(store, number, padding = 0) {
  let previousCursor = null;
  for (let i = 0; i < number; i++) {
    const native = String(i).padStart(3, '0');
    const batchId = 'distinct-' + native;
    const input = batch({ batchId, previousCursor,
      rows: [appearance({ game: native, athlete: native })],
      mappings: [{ kind: 'athlete', native, target: 'alias-' + native, locator: 'map1' }],
      extra: { padding: { data: 'x'.repeat(padding) } } });
    store.importBatch(input.manifest, input.rows);
    previousCursor = batchId;
  }
  store.freezeSnapshot('distinct');
}
test('entry limit leaves distinct overflow artifacts fully verified for mappings', t => {
  const { store } = setup(t);
  useMany(store, 14);
  const result = artifactWork(() => store.readSnapshot('distinct'));
  assert.equal(result.result.rows.length, 14);
  assert.equal(result.result.mappings.length, 14);
  assert.deepEqual(result.counts, work(20));
});

test('cumulative byte accounting prevents filling the entry cap with large parsed artifacts', t => {
  const { store } = setup(t);
  useMany(store, 4, 100000);
  const result = artifactWork(() => store.readSnapshot('distinct'));
  assert.equal(result.result.rows.length, 4);
  assert.equal(result.result.mappings.length, 4);
  assert.deepEqual(result.counts, work(6));
});

test('near-2 MiB artifacts are verified but never retained in the operation cache', t => {
  const { store } = setup(t);
  useMany(store, 1, 2 * 1024 * 1024 - 4096);
  const result = artifactWork(() => store.readSnapshot('distinct'));
  assert.equal(result.result.rows.length, 1);
  assert.equal(result.result.mappings.length, 1);
  assert.deepEqual(result.counts, work(2));
});

test('frozen digests, provider filters, cursors and final and empty pages are stable', t => {
  const { store, importFixture } = setup(t);
  const [parent] = importFixture(shared()).revisions;
  importFixture(batch({ provider: 'synthetic-beta', batchId: 'other' }));
  store.freezeSnapshot('original');
  const original = digestOf(store.readSnapshot('original'));
  importFixture(correction(parent));
  store.freezeSnapshot('corrected');
  const full = store.readSnapshot('corrected', { provider: 'synthetic-alpha' });
  assert.equal(full.rows[0].stats.PTS, 7);
  const first = store.readSnapshot('corrected', { provider: 'synthetic-alpha', limit: 1 });
  assert.ok(first.next);
  const last = store.readSnapshot('corrected', { provider: 'synthetic-alpha', limit: 1, after: first.next });
  assert.deepEqual([...first.rows, ...last.rows], full.rows);
  assert.equal(last.next, null);
  const empty = artifactWork(() => store.readSnapshot('corrected', { provider: 'synthetic-absent' }));
  assert.deepEqual(empty.result.rows, []);
  assert.deepEqual(empty.result.mappings, []);
  assert.equal(empty.result.next, null);
  assert.deepEqual(empty.counts, work(0));
  assert.equal(digestOf(store.readSnapshot('original')), original);
  assert.equal(digestOf(store.readSnapshot('corrected', { provider: 'synthetic-alpha' })), digestOf(full));
});
