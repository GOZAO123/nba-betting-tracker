import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openSyntheticHistoricalStore } from '../tools/synthetic-historical-store.mjs';
import { appearance, batch, correction } from './fixtures/synthetic-historical-fixture.mjs';

const original = execFileSync('git', ['cat-file', 'blob', 'db4eb063f936915a9238b97f22fc8adfa588caf6']);
assert.equal(createHash('sha256').update(original).digest('hex'),
  '448715eee3f159fcc89510096c16dcf0123d64b8aa66ab412cae7f2e79562566');
const { openSyntheticHistoricalStore: openBaseline } = await import('data:text/javascript;base64,' + original.toString('base64'));

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'nba-mapping-traversal-test-'));
  const handles = [];
  t.after(() => {
    try { for (const handle of handles.reverse()) handle.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  const open = (path = root, factory = openSyntheticHistoricalStore) => {
    const store = factory(path);
    handles.push(store);
    return store;
  };
  return { root, open, store: open() };
}
function add(store, item = batch()) {
  return store.importBatch(item.manifest, item.rows);
}
function input(provider, count = 72) {
  const natives = Array.from({ length: count }, (_, n) => String(n).padStart(4, '0'));
  return batch({ provider, batchId: provider + '-data',
    rows: natives.map((athlete, n) => appearance({ athlete, locator: 'row-' + n })),
    mappings: [...natives.map((native, n) => ({ kind: 'athlete', native, target: 'ath-' + native,
      locator: 'map-' + n })), { kind: 'team', native: '0001', target: 'team-1', locator: 'map-team' }] });
}
function collect(iterator) {
  const rows = [];
  const mappings = [];
  for (;;) {
    const { done, value } = iterator.next();
    if (done) return { rows, mappings, receipt: value };
    if (value.rows) rows.push(...value.rows);
    else mappings.push(...value.mappings);
  }
}
function digest(records) {
  const hash = createHash('sha256');
  for (const record of records) hash.update(JSON.stringify(record) + '\n');
  return hash.digest('hex');
}
function tamper(root, action) {
  const db = new DatabaseSync(join(root, 'history.sqlite'));
  try { action(db); } finally { db.close(); }
}

test('legacy shape is byte-identical and complete streams match independently expected order and digests', t => {
  const { store, open, root } = setup(t);
  const a = input('synthetic-a');
  const b = input('synthetic-b');
  add(store,b);
  add(store,a);
  store.freezeSnapshot('one');
  const baseline = open(root,openBaseline);
  const expectedOrder = [a,b].flatMap(item => item.manifest.mappings.map(m => [
    item.manifest.provider,m.kind,m.native,m.target,item.manifest.digest
  ]));
  for (const provider of [null,'synthetic-a','synthetic-b','synthetic-absent']) {
    const expectedRows = [];
    let after = null;
    let legacy;
    do {
      const expected = baseline.readSnapshot('one', { provider, after, limit: 120 });
      legacy = store.readSnapshot('one', { provider, after, limit: 120 });
      assert.equal(JSON.stringify(legacy), JSON.stringify(expected));
      expectedRows.push(...expected.rows);
      after = expected.next;
    } while (after !== null);
    for (const limit of [1,17,120]) {
      const out = collect(store.traverseVerifiedSnapshot('one', { provider, limit }));
      assert.deepEqual(out.rows, expectedRows);
      assert.deepEqual(out.mappings, legacy.mappings);
      const identities = out.mappings.map(m => [m.provider,m.kind,m.native,m.target,m.digest]);
      assert.deepEqual(identities, expectedOrder.filter(key => provider === null || key[0] === provider));
      assert.deepEqual(out.receipt, { kind:'complete-verified-snapshot-traversal', snapshotId:'one', provider,
        appearances:{ count:expectedRows.length, digest:digest(expectedRows) },
        mappings:{ count:legacy.mappings.length, digest:digest(legacy.mappings) } });
    }
  }
});

test('scoped mapping cursor rejects malformed, wrong snapshot and wrong provider tokens', t => {
  const { store } = setup(t);
  add(store,input('synthetic-a',3));
  store.freezeSnapshot('one');
  store.freezeSnapshot('other');
  const first = store.readSnapshotMappings('one',{ limit:1 });
  assert.equal(first.kind,'partial-validated-mappings');
  assert.equal(first.mappings[0].native,'0000');
  assert.equal(store.readSnapshotMappings('one',{ after:first.next }).mappings[0].native,'0001');
  for (const after of ['!', 'A', first.next + '=', 'A'.repeat(513),
    Buffer.from(JSON.stringify(['one',null,'synthetic-a','unsupported','0000'])).toString('base64url')]) {
    assert.throws(()=>store.readSnapshotMappings('one',{after}),/invalid mapping cursor/);
  }
  assert.throws(()=>store.readSnapshotMappings('other',{after:first.next}),/scope/);
  assert.throws(()=>store.readSnapshotMappings('one',{after:first.next,provider:'synthetic-a'}),/scope/);
  const scoped=store.readSnapshotMappings('one',{provider:'synthetic-a',limit:1});
  assert.throws(()=>store.readSnapshotMappings('one',{after:scoped.next}),/scope/);
  assert.equal(store.readSnapshotMappings('one',{after:scoped.next,provider:'synthetic-a',limit:120}).next,null);
  assert.deepEqual(store.readSnapshotMappings('one',{provider:'synthetic-absent'}).mappings,[]);
});

test('empty map and appearance sets and abbreviated consumption cannot imply completion', t => {
  const { store } = setup(t);
  store.freezeSnapshot('empty');
  const empty = collect(store.traverseVerifiedSnapshot('empty'));
  assert.equal(empty.receipt.mappings.count,0);
  assert.equal(empty.receipt.appearances.count,0);
  add(store,batch());
  store.freezeSnapshot('unmapped');
  assert.equal(collect(store.traverseVerifiedSnapshot('unmapped')).receipt.mappings.count,0);
  add(store,input('synthetic-b',3));
  store.freezeSnapshot('one');
  for (const field of ['rows','mappings']) {
    const iterator = store.traverseVerifiedSnapshot('one',{limit:1});
    while (!Object.hasOwn(iterator.next().value,field)) { /* advance to the requested partial stream */ }
    assert.deepEqual(iterator.return(),{done:true,value:undefined});
  }
});

for (const damage of ['missing','corrupt','tampered']) {
  test(damage+' mapping evidence fails without a terminal receipt and legacy calls reverify', t => {
    const {store,root}=setup(t);
    const item=input('synthetic-a',3);
    add(store,item);
    store.freezeSnapshot('one');
    const iterator=store.traverseVerifiedSnapshot('one');
    assert.equal(iterator.next().value.kind,'partial-validated-appearances');
    store.readSnapshot('one',{after:'~'});
    store.readSnapshotMappings('one');
    const path=join(root,'artifacts',item.manifest.digest);
    if (damage==='missing') unlinkSync(path);
    else if (damage==='corrupt') writeFileSync(path,Buffer.alloc(item.manifest.bytes.length));
    else tamper(root,db=>{
      db.exec('DROP TRIGGER mapping_no_UPDATE');
      db.exec("UPDATE mapping SET target='wrong' WHERE kind='team'");
    });
    const error=/missing|artifact integrity|unbound mapping/;
    assert.throws(()=>iterator.next(),error);
    assert.deepEqual(iterator.next(),{done:true,value:undefined});
    assert.throws(()=>store.readSnapshotMappings('one'),error);
    assert.throws(()=>store.readSnapshot('one',{after:'~'}),error);
  });
}

test('mapping-page cache overflow still verifies evidence, and appearance corruption prevents completion', t => {
  const {store,root}=setup(t);
  let previousCursor=null;
  let last;
  for(let n=0;n<12;n++){
    const native=String(n).padStart(4,'0');
    last=batch({batchId:'batch-'+n,previousCursor, rows:[appearance({athlete:native})],
      mappings:[{kind:'athlete',native,target:'ath-'+native,locator:'map1'}]});
    add(store,last);
    previousCursor=last.manifest.batchId;
  }
  store.freezeSnapshot('one');
  assert.equal(store.readSnapshotMappings('one').mappings.length,12);
  writeFileSync(join(root,'artifacts',last.manifest.digest),Buffer.alloc(last.manifest.bytes.length));
  assert.throws(()=>store.readSnapshotMappings('one'),/artifact integrity/);
  assert.throws(()=>collect(store.traverseVerifiedSnapshot('one')),/artifact integrity/);
});

for (const fault of ['missing','duplicate']) {
  test(fault+' mapping member cannot produce a complete receipt', t => {
    const {store}=setup(t);
    add(store,input('synthetic-a',3));
    store.freezeSnapshot('one');
    const prepare=DatabaseSync.prototype.prepare;
    try {
      DatabaseSync.prototype.prepare=function(sql){
        const stmt=prepare.call(this,sql);
        if (!sql.includes('FROM snapshot_mapping sm') || !sql.includes('LIMIT ?')) return stmt;
        return {all(...args){
          const rows=stmt.all(...args);
          return fault==='missing'?rows.slice(1):[rows[0],...rows];
        }};
      };
      assert.throws(()=>collect(store.traverseVerifiedSnapshot('one')),/count mismatch|duplicate or out-of-order/);
    } finally { DatabaseSync.prototype.prepare=prepare; }
  });
}

test('earlier frozen views and complete restored digests survive a correction', t => {
  const {store,root,open}=setup(t);
  const [parent]=add(store).revisions;
  store.freezeSnapshot('early');
  const before=collect(store.traverseVerifiedSnapshot('early'));
  add(store,correction(parent));
  store.freezeSnapshot('latest');
  const latest=collect(store.traverseVerifiedSnapshot('latest'));
  assert.notEqual(latest.receipt.appearances.digest,before.receipt.appearances.digest);
  assert.deepEqual(collect(store.traverseVerifiedSnapshot('early')),before);
  const backedUp=join(root,'backup');
  mkdirSync(backedUp);
  store.backup(backedUp);
  const restored=open(backedUp);
  assert.deepEqual(collect(restored.traverseVerifiedSnapshot('early')),before);
  assert.deepEqual(collect(restored.traverseVerifiedSnapshot('latest')),latest);
});
