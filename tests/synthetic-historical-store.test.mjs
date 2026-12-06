import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openSyntheticHistoricalStore } from '../tools/synthetic-historical-store.mjs';
import { appearance, batch, correction, finalAt, publishedAt, receivedAt, late } from './fixtures/synthetic-historical-fixture.mjs';

const worker = fileURLToPath(new URL('./fixtures/synthetic-historical-worker.mjs', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha(JSON.stringify(value));
const run = (store, input = batch()) => store.importBatch(input.manifest, input.rows);

function scratch(t, cleanup = []) {
  const root = mkdtempSync(join(tmpdir(), 'nba-synthetic-store-'));
  t.after(() => {
    try { for (const close of cleanup.reverse()) close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}
function setup(t) {
  const cleanup = [];
  const root = scratch(t, cleanup);
  const store = openSyntheticHistoricalStore(root);
  cleanup.push(() => store.close());
  return { root, store, cleanup };
}
function inspect(root, sql) {
  const db = new DatabaseSync(join(root, 'history.sqlite'), { readOnly: true });
  try { return db.prepare(sql).get(); } finally { db.close(); }
}
function child(t, root, action) {
  const process = fork(worker, [root, action], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const errors = [];
  process.stderr.on('data', data => errors.push(data.toString()));
  const exited = once(process, 'exit');
  const message = Promise.race([once(process, 'message').then(([item]) => item), exited.then(([code]) => {
    throw new Error('child exited before boundary: ' + code + ' ' + errors.join(''));
  })]);
  t.after(async () => { if (process.exitCode === null && process.signalCode === null) process.kill(); await exited; });
  return { process, message, exited };
}
function counts(root) {
  return inspect(root, `SELECT (SELECT count(*) FROM batch) AS batches,
    (SELECT count(*) FROM revision) AS revisions, (SELECT count(*) FROM cursor) AS cursors,
    (SELECT count(*) FROM delivery) AS deliveries`);
}

test('bounded synthetic import stores exact bytes and snapshot provenance', t => {
  const { root, store } = setup(t);
  const input = batch();
  const result = run(store, input);
  assert.equal(result.replayed, false);
  assert.deepEqual(readFileSync(join(root, 'artifacts', input.manifest.digest)), input.manifest.bytes);
  assert.deepEqual(store.verifyIntegrity(), { artifacts: 1 });
  store.freezeSnapshot('one');
  const [record] = store.readSnapshot('one').rows;
  assert.equal(record.revision, result.revisions[0]);
  assert.equal(record.athlete, '0002');
  assert.equal(record.digest, input.manifest.digest);
});

test('explicit correction and late receipt preserve earlier and as-of snapshots', t => {
  const { store } = setup(t);
  const [parent] = run(store).revisions;
  store.freezeSnapshot('before');
  const initial = digest(store.readSnapshot('before'));
  run(store, correction(parent));
  store.freezeSnapshot('after');
  store.freezeSnapshot('asof', { asOf: late });
  assert.equal(digest(store.readSnapshot('before')), initial);
  assert.equal(digest(store.readSnapshot('asof')), initial);
  assert.equal(store.readSnapshot('after').rows[0].stats.PTS, 7);
  assert.equal(store.readSnapshot('after').rows[0].correction.parent, parent);
});

test('corrections require both a prior subject and original evidence', t => {
  const { store } = setup(t);
  const [parent] = run(store).revisions;
  assert.throws(() => run(store, batch({ batchId: 'batch2', previousCursor: 'batch1',
    rows: [appearance({ stats: { PTS: 2, REB: 0, AST: 0, '3PT': 0 } })] })), /explicit correction/);
  const input = correction(parent);
  input.rows[0].correction.locator = 'other';
  assert.throws(() => run(store, input), /missing source locator|unbound correction/);
  assert.throws(() => run(store, correction('f'.repeat(64))), /invalid correction parent/);
});

test('replays retain one logical batch and separate delivery receipts', t => {
  const { root, store } = setup(t);
  const first = run(store);
  assert.deepEqual(run(store), { ...first, replayed: true });
  assert.equal(run(store, batch({ deliveryId: 'redelivery', retrieved: late })).replayed, true);
  assert.deepEqual({ ...counts(root) }, { batches: 1, revisions: 1, cursors: 1, deliveries: 2 });
  assert.throws(() => run(store, batch({ retrieved: late })), /delivery identity conflict/);
});

test('same batch key with different digest fails atomically', t => {
  const { root, store } = setup(t);
  run(store);
  assert.throws(() => run(store, batch({ deliveryId: 'separate', extra: { extra: { synthetic: true } } })),
    /batch identity conflict/);
  assert.equal(counts(root).deliveries, 1);
  assert.equal(readdirSync(join(root, 'artifacts')).length, 1);
});

test('competing processes return one import and one replay', { timeout: 10000 }, async t => {
  const { root } = setup(t);
  const first = child(t, root, 'normal');
  const second = child(t, root, 'normal');
  const messages = await Promise.all([first.message, second.message]);
  assert.deepEqual(messages.map(item => item.result?.replayed).sort(), [false, true]);
  assert.equal(counts(root).revisions, 1);
});

test('SQLite writer contention is bounded', { timeout: 12000 }, async t => {
  const { root, store } = setup(t);
  const holder = child(t, root, 'hold');
  assert.equal((await holder.message).point, 'during-transaction');
  const start = Date.now();
  assert.throws(() => run(store), /locked|busy/i);
  assert.ok(Date.now() - start < 4200);
  assert.deepEqual(await holder.exited, [0, null]);
  assert.equal(run(store).replayed, true);
});

for (const point of ['after-staging', 'after-finalization', 'during-transaction', 'after-commit']) {
  test('actual process termination at ' + point, { timeout: 10000 }, async t => {
    const cleanup = [];
    const root = scratch(t, cleanup);
    const interrupted = child(t, root, point);
    assert.equal((await interrupted.message).point, point);
    assert.equal(interrupted.process.kill('SIGKILL'), true);
    const [exitCode, signal] = await interrupted.exited;
    assert.ok(signal || exitCode !== 0);
    const store = openSyntheticHistoricalStore(root);
    cleanup.push(() => store.close());
    const committed = point === 'after-commit';
    assert.deepEqual(store.recover(), { removed: committed ? 0 : 1, artifacts: committed ? 1 : 0 });
    assert.equal(counts(root).cursors, committed ? 1 : 0);
    assert.equal(run(store).replayed, committed);
    assert.deepEqual({ ...counts(root) }, { batches: 1, revisions: 1, cursors: 1, deliveries: 1 });
    store.freezeSnapshot('recovered');
    assert.equal(store.readSnapshot('recovered').rows.length, 1);
  });
}

for (const defect of ['corrupt', 'missing']) {
  test('fails closed on ' + defect + ' referenced artifact', t => {
    const { root, store } = setup(t);
    const input = batch();
    run(store, input);
    store.freezeSnapshot('one');
    const path = join(root, 'artifacts', input.manifest.digest);
    if (defect === 'missing') unlinkSync(path);
    else writeFileSync(path, Buffer.alloc(input.manifest.bytes.length, 88));
    assert.throws(() => store.recover(), /artifact integrity|missing/);
    assert.throws(() => store.readSnapshot('one'), /artifact integrity|missing/);
    assert.throws(() => run(store, input), /artifact integrity|missing/);
  });
}

test('unknown publication and final timestamps stay null and are excluded as of a cutoff', t => {
  const { store } = setup(t);
  run(store, batch({ rows: [appearance({ publishedAt: null, finalAt: null })] }));
  store.freezeSnapshot('raw');
  assert.equal(store.readSnapshot('raw').rows[0].publishedAt, null);
  assert.equal(store.readSnapshot('raw').rows[0].finalAt, null);
  assert.equal(store.freezeSnapshot('asof', { asOf: late }).excludedByTime, 1);
  assert.equal(store.readSnapshot('asof').rows.length, 0);
});

test('conflicting siblings quarantine the subject in new snapshots', t => {
  const { store } = setup(t);
  const [parent] = run(store).revisions;
  run(store, correction(parent));
  store.freezeSnapshot('reviewed');
  run(store, correction(parent, { batchId: 'batch3', previousCursor: 'batch2', points: 9 }));
  assert.equal(store.freezeSnapshot('conflict').conflicts, 1);
  assert.equal(store.readSnapshot('conflict').rows.length, 0);
  assert.equal(store.readSnapshot('reviewed').rows[0].stats.PTS, 7);
});

test('exact and whole minutes, played zero, DNP and unknown remain distinct', t => {
  const { store } = setup(t);
  run(store, batch({ rows: [appearance(), appearance({ athlete: '0003', locator: 'row2',
    minutes: { raw: '12', precision: 'whole-minute', value: 12 } }),
  appearance({ athlete: '0004', locator: 'row3', participation: 'dnp', minutes: null }),
  appearance({ athlete: '0005', locator: 'row4', participation: 'unknown', minutes: null,
    stats: { PTS: null, REB: null, AST: null, '3PT': null } })] }));
  store.freezeSnapshot('minutes');
  const [exact, whole, dnp, unknown] = store.readSnapshot('minutes').rows;
  assert.deepEqual(exact.minutes, { raw: '12:34', precision: 'second', value: 754 });
  assert.deepEqual(whole.minutes, { raw: '12', precision: 'whole-minute', value: 12 });
  assert.deepEqual([exact.participation, exact.stats.PTS, dnp.participation, unknown.participation,
    unknown.stats.PTS], ['played', 0, 'dnp', 'unknown', null]);
});

test('malformed, undocumented minutes and contradictory DNP fail closed', t => {
  const { root, store } = setup(t);
  for (const minutes of [{ raw: '12:60', precision: 'second', value: 780 },
    { raw: '12.5', precision: 'decimal', value: 12.5 },
    { raw: '12', precision: 'whole-minute', value: 720 }]) {
    assert.throws(() => run(store, batch({ rows: [appearance({ minutes })] })), /minutes|minute/);
  }
  assert.throws(() => run(store, batch({ rows: [appearance({ participation: 'dnp' })] })), /DNP/);
  assert.throws(() => run(store, batch({ rows: [appearance({ participation: 'dnp', minutes: null,
    stats: { PTS: 1, REB: 0, AST: 0, '3PT': 0 } })] })), /DNP/);
  assert.equal(counts(root).batches, 0);
});

test('namespace and leading-zero preservation with conflicts rejected and mappings frozen', t => {
  const { root, store } = setup(t);
  const mapping = { kind: 'athlete', native: '0002', target: 'reviewed-alpha', locator: 'map1' };
  run(store, batch({ mappings: [mapping] }));
  store.freezeSnapshot('first');
  assert.throws(() => run(store, batch({ batchId: 'conflict', previousCursor: 'batch1', rows: [appearance({ athlete: '9' })],
    mappings: [{ ...mapping, target: 'other' }] })), /conflicting identity mapping/);
  assert.equal(counts(root).batches, 1);
  run(store, batch({ provider: 'synthetic-beta', batchId: 'beta', mappings: [{ ...mapping, target: 'reviewed-beta' }],
    rows: [appearance(), appearance({ athlete: '2', locator: 'row2' })] }));
  store.freezeSnapshot('both');
  assert.deepEqual(store.readSnapshot('both').rows.map(row => [row.source, row.athlete]),
    [['synthetic-alpha', '0002'], ['synthetic-beta', '0002'], ['synthetic-beta', '2']]);
  assert.deepEqual(store.readSnapshot('first').mappings.map(row => row.target), ['reviewed-alpha']);
  assert.deepEqual(store.readSnapshot('both').mappings.map(row => row.target), ['reviewed-alpha', 'reviewed-beta']);
});

test('stable bounded pagination and provider filter', t => {
  const { store } = setup(t);
  run(store, batch({ rows: [appearance({ athlete: '9', locator: 'last' }), appearance(),
    appearance({ athlete: '3', locator: 'middle' })] }));
  store.freezeSnapshot('one');
  const full = store.readSnapshot('one');
  const rows = [];
  let after = null;
  do {
    const page = store.readSnapshot('one', { limit: 1, after, provider: 'synthetic-alpha' });
    rows.push(...page.rows);
    after = page.next;
  } while (after !== null);
  assert.deepEqual(rows, full.rows);
  assert.deepEqual(store.readSnapshot('one', { provider: 'synthetic-none' }).rows, []);
  assert.throws(() => store.readSnapshot('one', { limit: 121 }), /pagination/);
});

test('consistent backup restores to another directory with same query digest', t => {
  const { root, store, cleanup } = setup(t);
  const [parent] = run(store).revisions;
  store.freezeSnapshot('old');
  run(store, correction(parent));
  store.freezeSnapshot('corrected');
  const backup = join(root, 'backup');
  mkdirSync(backup);
  assert.deepEqual(store.backup(backup), { artifacts: 2 });
  const restored = openSyntheticHistoricalStore(backup);
  cleanup.push(() => restored.close());
  assert.deepEqual(restored.verifyIntegrity(), { artifacts: 2 });
  for (const snapshot of ['old', 'corrected']) {
    assert.equal(digest(restored.readSnapshot(snapshot)), digest(store.readSnapshot(snapshot)));
  }
  assert.throws(() => store.backup(backup), /destination must be empty/);
});

test('rejects genuine, unsupported, malformed, oversized and path-like input', t => {
  const { root, store } = setup(t);
  for (const patch of [{ synthetic: false }, { contract: 'other' }, { provider: 'real' },
    { batchId: '../outside' }, { digest: '../outside' }, { bytes: Buffer.alloc(2 * 1024 * 1024 + 1) }]) {
    const input = batch();
    Object.assign(input.manifest, patch);
    assert.throws(() => run(store, input), /contract|invalid source/);
  }
  assert.throws(() => run(store, batch({ rows: Array.from({ length: 121 }, (_, n) =>
    appearance({ athlete: String(n), locator: 'row' + n })) })), /batch limit/);
  assert.throws(() => openSyntheticHistoricalStore('.'), /absolute directory/);
  const path = join(root, 'fake');
  mkdirSync(path);
  mkdirSync(join(path, 'history.sqlite'));
  assert.throws(() => openSyntheticHistoricalStore(path), /unsafe database path/);
  assert.equal(counts(root).batches, 0);
});

test('SQLite enforces immutable revisions and foreign keys', t => {
  const { root, store } = setup(t);
  run(store);
  const db = new DatabaseSync(join(root, 'history.sqlite'), { enableForeignKeyConstraints: true });
  try {
    assert.throws(() => db.exec("UPDATE revision SET body='altered'"), /immutable/);
    assert.throws(() => db.exec('DELETE FROM revision'), /immutable/);
    assert.throws(() => db.exec("INSERT INTO revision VALUES('x','x','missing',NULL,'{}')"), /FOREIGN KEY/);
  } finally { db.close(); }
});

test('only offline built-ins and no qualified evidence output', t => {
  const { store } = setup(t);
  const source = readFileSync(new URL('../tools/synthetic-historical-store.mjs', import.meta.url), 'utf8');
  assert.deepEqual([...source.matchAll(/from '(node:[^']+)'/g)].map(match => match[1]),
    ['node:crypto', 'node:fs', 'node:path', 'node:sqlite']);
  assert.doesNotMatch(source, /\b(fetch|XMLHttpRequest|WebSocket|firebase|https?|ledgerCaptureProspective)\b/i);
  run(store);
  store.freezeSnapshot('one');
  const view = store.readSnapshot('one');
  assert.deepEqual(Object.keys(view), ['kind', 'rows', 'mappings', 'next']);
  assert.equal(view.kind, 'nba-historical-synthetic-v2');
  for (const key of ['datasetKind', 'proof', 'outcomes', 'historyByAthlete', 'forecast', 'ledger']) {
    assert.equal(Object.hasOwn(view, key), false);
  }
});

test('rejects source-to-normalized changes for each statistic and for participation', t => {
  const { root, store } = setup(t);
  for (const key of ['PTS', 'REB', 'AST', '3PT']) {
    const input = batch();
    input.rows[0].stats[key] = 99;
    assert.throws(() => run(store, input), /source-to-normalized mismatch/);
  }
  const input = batch();
  input.rows[0].participation = 'unknown';
  assert.throws(() => run(store, input), /source-to-normalized mismatch/);
  assert.equal(counts(root).cursors, 0);
  assert.equal(readdirSync(join(root, 'artifacts')).length, 0);
});

test('rejects changed raw minutes, derived value and precision', t => {
  const { store } = setup(t);
  for (const [minutes, error] of [
    [{ raw: '30:00', precision: 'second', value: 1800 }, /source-to-normalized mismatch/],
    [{ raw: '12:34', precision: 'second', value: 755 }, /invalid exact minutes/],
    [{ raw: '12', precision: 'whole-minute', value: 12 }, /source-to-normalized mismatch/],
    [null, /source-to-normalized mismatch/]
  ]) {
    const input = batch();
    input.rows[0].minutes = minutes;
    assert.throws(() => run(store, input), error);
  }
});

test('binds source timestamps, including null, without replacing them with receipt time', t => {
  const { store } = setup(t);
  for (const field of ['finalAt', 'publishedAt']) {
    const input = batch();
    input.rows[0][field] = null;
    assert.throws(() => run(store, input), /source-to-normalized mismatch/);
  }
  const input = batch({ rows: [appearance({ finalAt: null, publishedAt: null })] });
  run(store, input);
  store.freezeSnapshot('unknown-bounds');
  assert.equal(store.readSnapshot('unknown-bounds').rows[0].publishedAt, null);
  assert.equal(store.readSnapshot('unknown-bounds').rows[0].retrievedAt, receivedAt);
});

test('distinguishes explicit null, zero, omitted and malformed values', t => {
  const { store } = setup(t);
  for (const stats of [{ PTS: null, REB: 0, AST: 0 }, { PTS: '0', REB: 0, AST: 0, '3PT': 0 }]) {
    assert.throws(() => run(store, batch({ rows: [appearance({ stats })] })), /invalid statistics/);
  }
  const nullable = appearance({ stats: { PTS: null, REB: 0, AST: 0, '3PT': 0 } });
  const tampered = batch({ rows: [nullable] });
  tampered.rows[0].stats.PTS = 0;
  assert.throws(() => run(store, tampered), /source-to-normalized mismatch/);
  const originalOmitted = batch();
  const envelope = JSON.parse(originalOmitted.manifest.bytes);
  delete envelope.records.row1.stats.PTS;
  originalOmitted.manifest.bytes = Buffer.from(JSON.stringify(envelope));
  originalOmitted.manifest.digest = sha(originalOmitted.manifest.bytes);
  assert.throws(() => run(store, originalOmitted), /source-to-normalized mismatch/);
  run(store, batch({ rows: [appearance({ stats: { PTS: null, REB: 0, AST: 0, '3PT': 0 } })] }));
  store.freezeSnapshot('nullable');
  assert.equal(store.readSnapshot('nullable').rows[0].stats.PTS, null);
  assert.equal(store.readSnapshot('nullable').rows[0].stats.REB, 0);
});

test('checks every known contradictory timestamp pair and permits equality', t => {
  const { root, store } = setup(t);
  for (const [row, error] of [
    [appearance({ finalAt: receivedAt }), /final after publication/],
    [appearance({ publishedAt: late }), /publication after retrieval/],
    [appearance({ finalAt: late, publishedAt: null }), /final after retrieval/]
  ]) {
    assert.throws(() => run(store, batch({ rows: [row] })), error);
  }
  assert.equal(counts(root).cursors, 0);
  run(store, batch({ rows: [appearance({ finalAt: receivedAt, publishedAt: receivedAt })] }));
  store.freezeSnapshot('equal', { asOf: late });
  assert.equal(store.readSnapshot('equal').rows.length, 1);
});

test('rejects team changes and backdated corrections without disturbing cursor or snapshots', t => {
  const { root, store } = setup(t);
  const [parent] = run(store).revisions;
  store.freezeSnapshot('before');
  const before = digest(store.readSnapshot('before'));
  assert.throws(() => run(store, correction(parent, { team: 'other-team' })), /historical team/);
  const corrected = correction(parent);
  const preParent = '2026-01-01T04:30:00.000Z';
  for (const [received, published] of [[preParent, publishedAt], [late, finalAt]]) {
    const backdated = batch({ batchId: 'batch2', previousCursor: 'batch1', retrieved: received,
      rows: [{ ...corrected.rows[0], publishedAt: published }] });
    assert.throws(() => run(store, backdated), /correction precedes parent/);
  }
  assert.equal(inspect(root, 'SELECT position FROM cursor').position, 'batch1');
  assert.equal(counts(root).batches, 1);
  assert.equal(digest(store.readSnapshot('before')), before);
  run(store, corrected);
  store.freezeSnapshot('after');
  assert.equal(store.readSnapshot('after').rows[0].team, '001');
  assert.equal(digest(store.readSnapshot('before')), before);
});

test('reverse mapping conflicts reject atomically within and across batches; cross-provider allowed', t => {
  const { root, store } = setup(t);
  const mapping = { kind: 'athlete', native: '0002', target: 'canonical', locator: 'map1' };
  const reverse = { ...mapping, native: '0003', locator: 'map2' };
  assert.throws(() => run(store, batch({ mappings: [mapping, reverse] })), /conflicting reverse/);
  assert.equal(counts(root).batches, 0);
  run(store, batch({ mappings: [mapping] }));
  store.freezeSnapshot('before-reverse');
  const previous = digest(store.readSnapshot('before-reverse'));
  const next = { batchId: 'batch2', previousCursor: 'batch1', rows: [appearance({ athlete: '0003' })] };
  assert.throws(() => run(store, batch({ ...next, mappings: [reverse] })), /conflicting reverse/);
  assert.equal(inspect(root, 'SELECT position FROM cursor').position, 'batch1');
  assert.equal(digest(store.readSnapshot('before-reverse')), previous);
  run(store, batch({ ...next, mappings: [] }));
  run(store, batch({ provider: 'synthetic-beta', batchId: 'other-provider', mappings: [reverse] }));
  store.freezeSnapshot('cross-provider');
  assert.deepEqual(store.readSnapshot('cross-provider').mappings.map(row => [row.native, row.target]),
    [['0002', 'canonical'], ['0003', 'canonical']]);
});

test('simultaneous conflicting reverse mappings commit exactly one batch', { timeout: 10000 }, async t => {
  const { root, store } = setup(t);
  const contenders = [child(t, root, 'reverse-alpha'), child(t, root, 'reverse-beta')];
  const messages = await Promise.all(contenders.map(contender => contender.message));
  assert.equal(messages.filter(message => message.result?.replayed === false).length, 1);
  assert.equal(messages.filter(message => /conflicting reverse/.test(message.failure ?? '')).length, 1);
  assert.deepEqual({ ...counts(root) }, { batches: 1, revisions: 1, cursors: 1, deliveries: 1 });
  store.freezeSnapshot('winner');
  assert.equal(store.readSnapshot('winner').mappings.length, 1);
});

test('rejects duplicate locators and duplicate object keys before the cursor advances', t => {
  const { root, store } = setup(t);
  const input = batch();
  input.rows.push(structuredClone(input.rows[0]));
  assert.throws(() => run(store, input), /duplicate source locator/);
  const duplicated = batch();
  duplicated.manifest.bytes = Buffer.from(duplicated.manifest.bytes.toString().replace(
    '"row1":', '"row1":null,"row1":'));
  duplicated.manifest.digest = sha(duplicated.manifest.bytes);
  assert.throws(() => run(store, duplicated), /noncanonical synthetic artifact/);
  assert.equal(counts(root).cursors, 0);
});

test('receipt replays cannot rewrite original retrieval or retroactively qualify a revision', t => {
  const { store } = setup(t);
  const first = batch({ retrieved: late });
  run(store, first);
  const replay = batch({ deliveryId: 'replay-with-earlier-receipt', retrieved: receivedAt });
  assert.equal(run(store, replay).replayed, true);
  store.freezeSnapshot('latest');
  assert.equal(store.readSnapshot('latest').rows[0].retrievedAt, late);
  store.freezeSnapshot('at-cutoff', { asOf: late });
  assert.equal(store.readSnapshot('at-cutoff').rows.length, 0);
});

test('integrity and readback detect a stored body inconsistent with original bytes', t => {
  const { root, store } = setup(t);
  run(store);
  store.freezeSnapshot('before-tamper');
  const db = new DatabaseSync(join(root, 'history.sqlite'));
  try {
    db.exec('DROP TRIGGER revision_no_UPDATE');
    const body = JSON.parse(db.prepare('SELECT body FROM revision').get().body);
    body.stats.PTS = 99;
    db.prepare('UPDATE revision SET body=?').run(JSON.stringify(body));
  } finally { db.close(); }
  assert.throws(() => store.verifyIntegrity(), /source-to-normalized mismatch/);
  assert.throws(() => store.readSnapshot('before-tamper'), /source-to-normalized mismatch/);
});

test('integrity detects a stored revision identifier inconsistent with its bound body', t => {
  const { root, store } = setup(t);
  run(store);
  const db = new DatabaseSync(join(root, 'history.sqlite'));
  try {
    db.exec('DROP TRIGGER revision_no_UPDATE');
    db.prepare('UPDATE revision SET id=?').run('1'.repeat(64));
  } finally { db.close(); }
  assert.throws(() => store.verifyIntegrity(), /stored revision identity or body mismatch/);
});
