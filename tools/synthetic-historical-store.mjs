import { createHash, randomUUID } from 'node:crypto';
import { constants, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const contract = 'nba-historical-synthetic-v2';
const maxBytes = 2 * 1024 * 1024;
const maxRows = 120;
const snapshotArtifactEntries = 8;
const snapshotArtifactWeight = 8 * 1024 * 1024;
const applicationId = 0x4e424148;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const stats = ['PTS', 'REB', 'AST', '3PT'];
const immutable = ['artifact', 'batch', 'delivery', 'revision', 'mapping', 'snapshot',
  'snapshot_revision', 'snapshot_mapping'];

const schema = `
  CREATE TABLE artifact(digest TEXT PRIMARY KEY, size INTEGER NOT NULL);
  CREATE TABLE batch(id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, provider TEXT NOT NULL,
    stream TEXT NOT NULL, digest TEXT NOT NULL REFERENCES artifact, received_at TEXT NOT NULL,
    prior_cursor TEXT, next_cursor TEXT NOT NULL, UNIQUE(provider,stream,next_cursor));
  CREATE TABLE delivery(id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES batch,
    received_at TEXT NOT NULL);
  CREATE TABLE cursor(provider TEXT, stream TEXT, position TEXT NOT NULL, PRIMARY KEY(provider,stream));
  CREATE TABLE revision(id TEXT PRIMARY KEY, subject TEXT NOT NULL,
    batch_id TEXT NOT NULL REFERENCES batch, parent TEXT REFERENCES revision,
    body TEXT NOT NULL);
  CREATE INDEX revision_subject ON revision(subject);
  CREATE INDEX revision_parent ON revision(parent);
  CREATE TABLE mapping(provider TEXT, kind TEXT, native_id TEXT, target TEXT NOT NULL,
    batch_id TEXT NOT NULL REFERENCES batch, locator TEXT NOT NULL,
    PRIMARY KEY(provider,kind,native_id), UNIQUE(provider,kind,target));
  CREATE TABLE snapshot(id TEXT PRIMARY KEY, as_of TEXT);
  CREATE TABLE snapshot_revision(snapshot_id TEXT REFERENCES snapshot, subject TEXT, revision_id TEXT REFERENCES revision,
    PRIMARY KEY(snapshot_id,subject));
  CREATE TABLE snapshot_mapping(snapshot_id TEXT REFERENCES snapshot, provider TEXT, kind TEXT, native_id TEXT,
    PRIMARY KEY(snapshot_id,provider,kind,native_id),
    FOREIGN KEY(provider,kind,native_id) REFERENCES mapping);
  ${immutable.flatMap(table => ['UPDATE', 'DELETE'].map(op =>
    `CREATE TRIGGER ${table}_no_${op} BEFORE ${op} ON ${table}
      BEGIN SELECT RAISE(ABORT,'immutable history'); END;`)).join('\n')}
  PRAGMA application_id=${applicationId};
  PRAGMA user_version=2;
`;

const integrityIndexes = `
  CREATE INDEX batch_digest_lookup ON batch(digest);
  CREATE INDEX revision_batch_lookup ON revision(batch_id);
  CREATE INDEX mapping_batch_lookup ON mapping(batch_id);
`;
let expectedSchemas;

function schemaIdentity(db) {
  return JSON.stringify(db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all());
}

function syntheticSchemas() {
  if (!expectedSchemas) {
    const reference = new DatabaseSync(':memory:');
    try {
      reference.exec(schema);
      const legacy = schemaIdentity(reference);
      reference.exec(integrityIndexes);
      expectedSchemas = { legacy, indexed: schemaIdentity(reference) };
    } finally { reference.close(); }
  }
  return expectedSchemas;
}

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}
function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function id(value) {
  return typeof value === 'string' && idPattern.test(value);
}
function text(value, limit = 128) {
  return typeof value === 'string' && value.length > 0 && value.length <= limit;
}
function hasFields(value, fields) {
  return value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}
function instant(value) {
  return value === null || (typeof value === 'string' && value.length === 24 &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
}
function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function durableWrite(path, bytes) {
  const descriptor = openSync(path, 'wx', 0o600);
  try {
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
}
function maybeStat(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}
function checkedFile(path, limit) {
  const info = maybeStat(path);
  requireThat(info?.isFile() && info.size <= limit, 'missing, unsafe, or oversized file');
  return info;
}
function directory(path) {
  requireThat(typeof path === 'string' && isAbsolute(path), 'absolute directory required');
  const canonical = resolve(path);
  requireThat(maybeStat(canonical)?.isDirectory() && realpathSync(canonical) === canonical,
    'existing real directory required');
  return canonical;
}
function validateMinutes(minutes) {
  if (minutes === null) return;
  requireThat(hasFields(minutes, ['raw', 'precision', 'value']) && count(minutes.value),
    'invalid minutes');
  if (minutes.precision === 'second') {
    const match = typeof minutes.raw === 'string' && /^(\d{1,2}):([0-5]\d)$/.exec(minutes.raw);
    requireThat(match && minutes.value === Number(match[1]) * 60 + Number(match[2]) &&
      minutes.value <= 120 * 60, 'invalid exact minutes');
  } else {
    requireThat(minutes.precision === 'whole-minute' && /^\d{1,3}$/.test(minutes.raw) &&
      typeof minutes.raw === 'string' && minutes.value === Number(minutes.raw) && minutes.value <= 120,
    'invalid whole-minute value');
  }
}
function normalize(row, manifest) {
  requireThat(hasFields(row, ['game', 'team', 'athlete', 'locator', 'publishedAt', 'finalAt',
    'participation', 'minutes', 'stats', 'correction']), 'invalid row');
  requireThat([row.game, row.team, row.athlete, row.locator].every(id) &&
    instant(row.publishedAt) && instant(row.finalAt), 'invalid row provenance');
  requireThat(row.publishedAt === null || row.publishedAt <= manifest.receivedAt,
    'publication after retrieval');
  requireThat(row.finalAt === null || row.publishedAt === null || row.finalAt <= row.publishedAt,
    'final after publication');
  requireThat(row.finalAt === null || row.finalAt <= manifest.receivedAt, 'final after retrieval');
  requireThat(['played', 'dnp', 'unknown'].includes(row.participation) &&
    hasFields(row.stats, stats) && stats.every(key => row.stats[key] === null ||
      (count(row.stats[key]) && row.stats[key] <= 999)), 'invalid statistics');
  validateMinutes(row.minutes);
  requireThat(row.participation !== 'dnp' || (!(row.minutes?.value > 0) &&
    stats.every(key => !(row.stats[key] > 0))), 'contradictory DNP');
  requireThat(row.correction === null || (hasFields(row.correction, ['parent', 'locator']) &&
    typeof row.correction.parent === 'string' && digestPattern.test(row.correction.parent) &&
    id(row.correction.locator) && row.correction.locator !== row.locator), 'invalid correction evidence');
  const subject = JSON.stringify([manifest.provider, row.game, row.athlete]);
  const body = JSON.stringify({
    team: row.team, locator: row.locator, publishedAt: row.publishedAt, finalAt: row.finalAt,
    participation: row.participation,
    minutes: row.minutes === null ? null : {
      raw: row.minutes.raw, precision: row.minutes.precision, value: row.minutes.value
    },
    stats: Object.fromEntries(stats.map(key => [key, row.stats[key]])),
    correction: row.correction === null ? null : { parent: row.correction.parent, locator: row.correction.locator }
  });
  return { subject, body, parent: row.correction?.parent ?? null,
    id: sha256(JSON.stringify([subject, manifest.digest, body])) };
}

function parseSource(bytes) {
  let original;
  try { original = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('invalid synthetic artifact'); }
  requireThat(hasFields(original, ['contract', 'synthetic', 'records']) &&
    original.contract === contract && original.synthetic === true &&
    original.records && Object.getPrototypeOf(original.records) === Object.prototype &&
    Object.keys(original.records).length <= 3 * maxRows &&
    bytes.equals(Buffer.from(JSON.stringify(original))), 'invalid or noncanonical synthetic artifact envelope');
  return original.records;
}

function sourceRecord(records, locator) {
  requireThat(id(locator) && Object.hasOwn(records, locator), 'missing source locator');
  return records[locator];
}

function bindRevision(row, provenance, records) {
  const revision = normalize(row, provenance);
  const record = sourceRecord(records, row.locator);
  requireThat(hasFields(record, ['game', 'team', 'athlete', 'publishedAt', 'finalAt',
    'participation', 'minutes', 'stats']) && ['game', 'team', 'athlete', 'publishedAt',
    'finalAt', 'participation'].every(key => record[key] === row[key]) &&
    hasFields(record.stats, stats) && stats.every(key => record.stats[key] === row.stats[key]) &&
    (row.minutes === null ? record.minutes === null :
      hasFields(record.minutes, ['raw', 'precision']) && record.minutes.raw === row.minutes.raw &&
      record.minutes.precision === row.minutes.precision), 'source-to-normalized mismatch');
  if (row.correction) {
    const evidence = sourceRecord(records, row.correction.locator);
    requireThat(hasFields(evidence, ['corrects', 'row']) && evidence.corrects === row.correction.parent &&
      evidence.row === row.locator, 'unbound correction evidence');
  }
  return revision;
}

function bindMapping(mapping, records) {
  requireThat(hasFields(mapping, ['kind', 'native', 'target', 'locator']) &&
    ['game', 'team', 'athlete'].includes(mapping.kind) && id(mapping.native) &&
    id(mapping.target) && id(mapping.locator), 'invalid synthetic mapping');
  const evidence = sourceRecord(records, mapping.locator);
  requireThat(hasFields(evidence, ['kind', 'native', 'target', 'locator']) &&
    Object.keys(mapping).every(key => evidence[key] === mapping[key]), 'unbound mapping evidence');
  return [mapping.kind, mapping.native, mapping.target, mapping.locator];
}

function checkCorrection(parent, child, receivedAt) {
  requireThat(parent?.subject === child.subject, 'invalid correction parent');
  const prior = JSON.parse(parent.body);
  const next = JSON.parse(child.body);
  requireThat(prior.team === next.team, 'statistical correction changes historical team');
  requireThat(parent.received_at <= receivedAt &&
    (prior.publishedAt === null || next.publishedAt === null || prior.publishedAt <= next.publishedAt),
  'correction precedes parent observation or publication');
}

function prepare(manifest, rows) {
  requireThat(hasFields(manifest, ['contract', 'synthetic', 'provider', 'stream', 'batchId',
    'deliveryId', 'digest', 'bytes', 'previousCursor', 'nextCursor', 'receivedAt', 'mappings']) &&
    manifest.contract === contract && manifest.synthetic === true &&
    typeof manifest.provider === 'string' && manifest.provider.startsWith('synthetic-') &&
    [manifest.provider, manifest.stream, manifest.batchId, manifest.deliveryId, manifest.nextCursor].every(id) &&
    (manifest.previousCursor === null || id(manifest.previousCursor)) &&
    manifest.nextCursor !== manifest.previousCursor && instant(manifest.receivedAt) &&
    manifest.receivedAt !== null, 'unsupported synthetic source contract');
  requireThat(Buffer.isBuffer(manifest.bytes) && manifest.bytes.length > 0 && manifest.bytes.length <= maxBytes &&
    typeof manifest.digest === 'string' && sha256(manifest.bytes) === manifest.digest, 'invalid source bytes or digest');
  const records = parseSource(manifest.bytes);
  requireThat(Array.isArray(rows) && rows.length > 0 && rows.length <= maxRows &&
    Array.isArray(manifest.mappings) && manifest.mappings.length <= maxRows, 'batch limit exceeded');
  const locators = new Set();
  function useLocator(locator) {
    requireThat(!locators.has(locator), 'duplicate source locator');
    locators.add(locator);
  }
  const revisions = Array.from(rows, row => {
    const revision = bindRevision(row, manifest, records);
    useLocator(row.locator);
    if (row.correction) useLocator(row.correction.locator);
    return revision;
  }).sort((a, b) => a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0);
  requireThat(new Set(revisions.map(row => row.subject)).size === revisions.length, 'duplicate subject in batch');
  const mappings = Array.from(manifest.mappings, mapping => {
    const bound = bindMapping(mapping, records);
    useLocator(mapping.locator);
    return bound;
  }).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0);
  requireThat(new Set(mappings.map(([kind, native]) => JSON.stringify([kind, native]))).size === mappings.length,
    'duplicate mapping in batch');
  requireThat(new Set(mappings.map(([kind, , target]) => JSON.stringify([kind, target]))).size === mappings.length,
    'conflicting reverse identity mapping');
  const fingerprint = sha256(JSON.stringify([manifest.provider, manifest.stream, manifest.digest,
    manifest.previousCursor, manifest.nextCursor, revisions, mappings]));
  return { revisions, mappings, fingerprint };
}

export function openSyntheticHistoricalStore(root, { boundary = () => {} } = {}) {
  const home = directory(root);
  const dbPath = join(home, 'history.sqlite');
  const artifacts = join(home, 'artifacts');
  if (!existsSync(artifacts)) {
    try { mkdirSync(artifacts); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  directory(artifacts);
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const info = maybeStat(dbPath + suffix);
    requireThat(!info || info.isFile(), 'unsafe database path');
  }
  const db = new DatabaseSync(dbPath, { enableForeignKeyConstraints: true });
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA synchronous=EXTRA; PRAGMA trusted_schema=OFF;');
    transaction(() => {
      const app = db.prepare('PRAGMA application_id').get().application_id;
      const version = db.prepare('PRAGMA user_version').get().user_version;
      requireThat(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete' &&
        db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1, 'unsafe SQLite settings');
      if (app === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
        db.exec(schema);
        db.exec(integrityIndexes);
      } else {
        requireThat(app === applicationId && version === 2, 'unsupported database');
        const known = syntheticSchemas();
        const actual = schemaIdentity(db);
        requireThat(actual === known.legacy || actual === known.indexed, 'unsupported synthetic database schema');
        if (actual === known.legacy) db.exec(integrityIndexes);
      }
    });
  } catch (error) { db.close(); throw error; }

  function verifyArtifact(digest, size) {
    requireThat(digestPattern.test(digest) && count(size) && size > 0 && size <= maxBytes,
      'invalid stored artifact metadata');
    const file = join(artifacts, digest);
    requireThat(checkedFile(file, maxBytes).size === size && sha256(readFileSync(file)) === digest,
      'artifact integrity failure');
    return file;
  }
  function loadSnapshotArtifact(digest, size) {
    requireThat(typeof digest === 'string' && digestPattern.test(digest) &&
      count(size) && size > 0 && size <= maxBytes, 'invalid stored artifact metadata');
    const file = join(artifacts, digest);
    requireThat(checkedFile(file, maxBytes).size === size, 'artifact integrity failure');
    // Read at most the recorded length plus one byte so an unexpectedly grown file fails closed.
    const buffer = Buffer.allocUnsafe(size + 1);
    const descriptor = openSync(file, 'r');
    let offset = 0;
    try {
      while (offset < buffer.length) {
        const length = readSync(descriptor, buffer, offset, buffer.length - offset, null);
        if (length === 0) break;
        offset += length;
      }
    } finally { closeSync(descriptor); }
    requireThat(offset === size, 'artifact integrity failure');
    const bytes = buffer.subarray(0, size);
    requireThat(sha256(bytes) === digest, 'artifact integrity failure');
    return parseSource(bytes);
  }
  function storedRevision(row, records) {
    const [provider, game, athlete] = JSON.parse(row.subject);
    const body = JSON.parse(row.body);
    requireThat(provider === row.provider, 'stored revision provider mismatch');
    const bound = bindRevision({ ...body, game, athlete }, {
      provider, digest: row.digest, receivedAt: row.received_at
    }, records);
    requireThat(bound.id === row.id && bound.subject === row.subject && bound.body === row.body &&
      bound.parent === row.parent, 'stored revision identity or body mismatch');
    return { source: provider, game, athlete, revision: row.id, digest: row.digest,
      retrievedAt: row.received_at, ...body };
  }
  function verify() {
    requireThat(db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok' &&
      db.prepare('PRAGMA foreign_key_check').all().length === 0, 'SQLite integrity failure');
    const known = db.prepare('SELECT digest,size FROM artifact ORDER BY digest').all();
    for (const { digest, size } of known) {
      const records = parseSource(readFileSync(verifyArtifact(digest, size)));
      const revisions = db.prepare(`SELECT r.*, b.provider, b.received_at, b.digest
        FROM revision r JOIN batch b ON b.id=r.batch_id WHERE b.digest=?`).iterate(digest);
      for (const row of revisions) {
        storedRevision(row, records);
        if (row.parent) checkCorrection(parentRevision(row.parent), row, row.received_at);
      }
      const mappings = db.prepare(`SELECT m.kind,m.native_id AS native,m.target,m.locator
        FROM mapping m JOIN batch b ON b.id=m.batch_id WHERE b.digest=?`).iterate(digest);
      for (const mapping of mappings) bindMapping({ ...mapping }, records);
    }
    return known;
  }
  function recover() {
    return transaction(() => {
      const known = new Set(verify().map(row => row.digest));
      let removed = 0;
      for (const entry of readdirSync(artifacts)) {
        const orphan = digestPattern.test(entry) && !known.has(entry);
        if (!orphan && !/^stage-[a-f0-9-]{36}$/.test(entry)) continue;
        const path = join(artifacts, entry);
        checkedFile(path, maxBytes);
        unlinkSync(path);
        removed++;
      }
      return { removed, artifacts: known.size };
    });
  }

  function parentRevision(id) {
    return db.prepare(`SELECT r.subject,r.body,b.received_at FROM revision r
      JOIN batch b ON b.id=r.batch_id WHERE r.id=?`).get(id);
  }

  function importBatch(manifest, rows) {
    // Copy caller-owned bytes before the transaction and its test fault seam.
    const { revisions, mappings, fingerprint } = prepare(manifest, rows);
    const sourceBytes = Buffer.from(manifest.bytes);
    const result = transaction(() => {
      const old = db.prepare('SELECT fingerprint FROM batch WHERE id=?').get(manifest.batchId);
      const delivery = db.prepare('SELECT batch_id,received_at FROM delivery WHERE id=?').get(manifest.deliveryId);
      requireThat(!delivery || (delivery.batch_id === manifest.batchId &&
        delivery.received_at === manifest.receivedAt), 'delivery identity conflict');
      if (old) {
        requireThat(old.fingerprint === fingerprint, 'batch identity conflict');
        verifyArtifact(manifest.digest, manifest.bytes.length);
        if (!delivery) db.prepare('INSERT INTO delivery VALUES(?,?,?)').run(
          manifest.deliveryId, manifest.batchId, manifest.receivedAt);
        return { replayed: true, revisions: revisions.map(row => row.id) };
      }
      const cursor = db.prepare('SELECT position FROM cursor WHERE provider=? AND stream=?').get(
        manifest.provider, manifest.stream)?.position ?? null;
      requireThat(cursor === manifest.previousCursor, 'cursor conflict');
      for (const revision of revisions) {
        const existing = db.prepare('SELECT id FROM revision WHERE id=?').get(revision.id);
        if (existing) continue;
        if (revision.parent) {
          checkCorrection(parentRevision(revision.parent), revision, manifest.receivedAt);
        } else {
          requireThat(!db.prepare('SELECT 1 FROM revision WHERE subject=?').get(revision.subject),
            'explicit correction required');
        }
      }
      for (const [kind, native, target] of mappings) {
        const oldMapping = db.prepare('SELECT target FROM mapping WHERE provider=? AND kind=? AND native_id=?')
          .get(manifest.provider, kind, native);
        requireThat(!oldMapping || oldMapping.target === target, 'conflicting identity mapping');
        const reverse = db.prepare('SELECT native_id FROM mapping WHERE provider=? AND kind=? AND target=?')
          .get(manifest.provider, kind, target);
        requireThat(!reverse || reverse.native_id === native, 'conflicting reverse identity mapping');
      }

      const stage = join(artifacts, 'stage-' + randomUUID());
      const file = join(artifacts, manifest.digest);
      const registered = db.prepare('SELECT size FROM artifact WHERE digest=?').get(manifest.digest);
      if (registered || maybeStat(file)) verifyArtifact(manifest.digest, manifest.bytes.length);
      else {
        durableWrite(stage, sourceBytes);
        boundary('after-staging');
        linkSync(stage, file);
        unlinkSync(stage);
        boundary('after-finalization');
      }
      db.prepare('INSERT OR IGNORE INTO artifact VALUES(?,?)').run(manifest.digest, manifest.bytes.length);
      db.prepare('INSERT INTO batch VALUES(?,?,?,?,?,?,?,?)').run(manifest.batchId, fingerprint,
        manifest.provider, manifest.stream, manifest.digest, manifest.receivedAt, manifest.previousCursor, manifest.nextCursor);
      db.prepare('INSERT INTO delivery VALUES(?,?,?)').run(manifest.deliveryId, manifest.batchId, manifest.receivedAt);
      for (const row of revisions) db.prepare('INSERT OR IGNORE INTO revision VALUES(?,?,?,?,?)').run(
        row.id, row.subject, manifest.batchId, row.parent, row.body);
      for (const [kind, native, target, locator] of mappings) {
        db.prepare('INSERT OR IGNORE INTO mapping VALUES(?,?,?,?,?,?)').run(
          manifest.provider, kind, native, target, manifest.batchId, locator);
      }
      db.prepare(`INSERT INTO cursor VALUES(?,?,?) ON CONFLICT(provider,stream)
        DO UPDATE SET position=excluded.position`).run(manifest.provider, manifest.stream, manifest.nextCursor);
      boundary('during-transaction');
      return { replayed: false, revisions: revisions.map(row => row.id) };
    });
    boundary('after-commit');
    return result;
  }

  function freezeSnapshot(snapshotId, { asOf = null } = {}) {
    requireThat(id(snapshotId) && instant(asOf), 'invalid snapshot selection');
    return transaction(() => {
      verify();
      db.prepare('INSERT INTO snapshot VALUES(?,?)').run(snapshotId, asOf);
      const rows = db.prepare(`SELECT revision.*,batch.received_at FROM revision
        JOIN batch ON batch.id=revision.batch_id ORDER BY subject,id`).all();
      const eligible = rows.filter(row => {
        if (asOf === null) return true;
        const { publishedAt, finalAt } = JSON.parse(row.body);
        return publishedAt !== null && finalAt !== null && finalAt < asOf &&
          publishedAt < asOf && row.received_at < asOf;
      });
      const byId = new Map(eligible.map(row => [row.id, row]));
      const coherent = eligible.filter(row => {
        let ancestor = row.parent;
        while (ancestor) {
          const prior = byId.get(ancestor);
          if (!prior) return false;
          ancestor = prior.parent;
        }
        return true;
      });
      const parents = new Set(coherent.map(row => row.parent));
      const leaves = new Map();
      for (const row of coherent) {
        if (!parents.has(row.id)) {
          const group = leaves.get(row.subject) ?? [];
          group.push(row.id);
          leaves.set(row.subject, group);
        }
      }
      let conflicts = 0;
      const insert = db.prepare('INSERT INTO snapshot_revision VALUES(?,?,?)');
      for (const [subject, list] of leaves) {
        if (list.length === 1) insert.run(snapshotId, subject, list[0]);
        else conflicts++;
      }
      db.prepare(`INSERT INTO snapshot_mapping SELECT ?,m.provider,m.kind,m.native_id
        FROM mapping m JOIN batch b ON b.id=m.batch_id WHERE ? IS NULL OR b.received_at < ?`)
        .run(snapshotId, asOf, asOf);
      return { conflicts, excludedByTime: rows.length - coherent.length };
    });
  }

  function assertSnapshot(snapshotId, provider, limit) {
    requireThat(id(snapshotId) && count(limit) && limit > 0 && limit <= maxRows &&
      (provider === null || id(provider)), 'invalid pagination');
    requireThat(db.prepare('SELECT 1 FROM snapshot WHERE id=?').get(snapshotId), 'unknown snapshot');
  }

  function appearancePage(snapshotId, provider, after, limit, recordsFor) {
    requireThat(after === null || text(after, 256), 'invalid pagination');
    const filters = ['sr.snapshot_id=?'];
    const parameters = [snapshotId];
    if (after !== null) {
      filters.push('sr.subject>?');
      parameters.push(after);
    }
    if (provider !== null) {
      filters.push('b.provider=?');
      parameters.push(provider);
    }
    const page = db.prepare(`SELECT sr.subject,r.id,r.body,r.parent,b.digest,b.received_at,b.provider
      FROM snapshot_revision sr JOIN revision r ON r.id=sr.revision_id JOIN batch b ON b.id=r.batch_id
      WHERE ${filters.join(' AND ')}
      ORDER BY sr.subject LIMIT ?`).all(...parameters, limit + 1);
    const rows = page.slice(0, limit).map(row => storedRevision(row, recordsFor(row.digest)));
    return { rows, next: page.length > limit ? page[limit - 1].subject : null };
  }

  function withSnapshotArtifacts(read) {
    const cache = new Map();
    const artifactSize = db.prepare('SELECT size FROM artifact WHERE digest=?');
    let cachedWeight = 0;
    function recordsFor(digest) {
      const size = artifactSize.get(digest)?.size;
      const cached = cache.get(digest);
      if (cached) {
        requireThat(cached.size === size, 'inconsistent stored artifact metadata');
        return cached.records;
      }
      const records = loadSnapshotArtifact(digest, size);
      // Account for parsed objects and strings conservatively. Large artifacts remain uncached.
      const weight = size * 32 + 4096;
      if (cache.size < snapshotArtifactEntries && cachedWeight + weight <= snapshotArtifactWeight) {
        cache.set(digest, { size, records });
        cachedWeight += weight;
      }
      return records;
    }
    try { return read(recordsFor); } finally { cache.clear(); }
  }

  function validateMappings(mappings, recordsFor) {
    for (const { kind, native, target, locator, digest } of mappings) {
      bindMapping({ kind, native, target, locator }, recordsFor(digest));
    }
  }

  function readSnapshot(snapshotId, { after = null, limit = 50, provider = null } = {}) {
    requireThat(after === null || text(after, 256), 'invalid pagination');
    assertSnapshot(snapshotId, provider, limit);
    return withSnapshotArtifacts(recordsFor => {
      const { rows, next } = appearancePage(snapshotId, provider, after, limit, recordsFor);
      const mappings = db.prepare(`SELECT m.provider,m.kind,m.native_id AS native,m.target,m.locator,b.digest
        FROM snapshot_mapping sm JOIN mapping m USING(provider,kind,native_id) JOIN batch b ON b.id=m.batch_id
        WHERE sm.snapshot_id=? AND (? IS NULL OR m.provider=?) ORDER BY m.provider,m.kind,m.native_id`)
        .all(snapshotId, provider, provider);
      validateMappings(mappings, recordsFor);
      return { kind: contract, rows, mappings, next };
    });
  }

  function readSnapshotAppearances(snapshotId, { after = null, limit = 50, provider = null } = {}) {
    assertSnapshot(snapshotId, provider, limit);
    return withSnapshotArtifacts(recordsFor => ({
      kind: 'partial-validated-appearances', snapshotId, provider,
      ...appearancePage(snapshotId, provider, after, limit, recordsFor)
    }));
  }

  function mappingKey(row) {
    return [row.provider, row.kind, row.native];
  }

  function encodeMappingCursor(snapshotId, provider, key) {
    return Buffer.from(JSON.stringify([snapshotId, provider, ...key])).toString('base64url');
  }

  function decodeMappingCursor(after, snapshotId, provider) {
    requireThat(typeof after === 'string' && after.length <= 512 && /^[A-Za-z0-9_-]+$/.test(after),
      'invalid mapping cursor');
    let decoded;
    try { decoded = JSON.parse(Buffer.from(after, 'base64url').toString('utf8')); }
    catch { throw new Error('invalid mapping cursor'); }
    requireThat(Array.isArray(decoded) && decoded.length === 5, 'invalid mapping cursor');
    const [snapshot, scope, source, kind, native] = decoded;
    const key = [source, kind, native];
    requireThat(snapshot === snapshotId && scope === provider && (provider === null || source === provider) &&
      id(source) && ['game', 'team', 'athlete'].includes(kind) && id(native) &&
      encodeMappingCursor(snapshotId, provider, key) === after, 'invalid mapping cursor or scope');
    return key;
  }

  function readSnapshotMappings(snapshotId, { after = null, limit = 50, provider = null } = {}) {
    assertSnapshot(snapshotId, provider, limit);
    const filters = ['sm.snapshot_id=?'];
    const parameters = [snapshotId];
    if (provider !== null) {
      filters.push('sm.provider=?');
      parameters.push(provider);
    }
    if (after !== null) {
      const key = decodeMappingCursor(after, snapshotId, provider);
      filters.push(provider === null ? '(sm.provider,sm.kind,sm.native_id)>(?,?,?)' : '(sm.kind,sm.native_id)>(?,?)');
      parameters.push(...(provider === null ? key : key.slice(1)));
    }
    const page = db.prepare(`SELECT m.provider,m.kind,m.native_id AS native,m.target,m.locator,b.digest
      FROM snapshot_mapping sm JOIN mapping m USING(provider,kind,native_id) JOIN batch b ON b.id=m.batch_id
      WHERE ${filters.join(' AND ')} ORDER BY sm.provider,sm.kind,sm.native_id LIMIT ?`).all(...parameters, limit + 1);
    const mappings = page.slice(0, limit);
    withSnapshotArtifacts(recordsFor => validateMappings(mappings, recordsFor));
    return { kind: 'partial-validated-mappings', snapshotId, provider, mappings,
      next: page.length > limit ? encodeMappingCursor(snapshotId, provider, mappingKey(mappings.at(-1))) : null };
  }

  function* traverseVerifiedSnapshot(snapshotId, { limit = 120, provider = null } = {}) {
    assertSnapshot(snapshotId, provider, limit);
    // Count frozen members, independently of the joins and cursors used to emit pages.
    const expectedAppearances = db.prepare(`SELECT count(*) AS n FROM snapshot_revision
      WHERE snapshot_id=? AND (? IS NULL OR json_extract(subject,'$[0]')=?)`).get(snapshotId, provider, provider).n;
    const expectedMappings = db.prepare(`SELECT count(*) AS n FROM snapshot_mapping
      WHERE snapshot_id=? AND (? IS NULL OR provider=?)`).get(snapshotId, provider, provider).n;
    const appearances = yield* traversePages(readSnapshotAppearances, 'rows', row =>
      [row.source, row.game, row.athlete], expectedAppearances);
    const mappings = yield* traversePages(readSnapshotMappings, 'mappings', mappingKey, expectedMappings);
    return { kind: 'complete-verified-snapshot-traversal', snapshotId, provider, appearances, mappings };

    function* traversePages(read, field, keyOf, expected) {
      const hash = createHash('sha256');
      let after = null;
      let previous = null;
      let count = 0;
      do {
        const page = read(snapshotId, { after, provider, limit });
        for (const record of page[field]) {
          const key = keyOf(record);
          requireThat(provider === null || key[0] === provider, 'unexpected snapshot provider');
          // Identifiers use the store's ASCII alphabet, so JS and SQLite sort these keys alike.
          const orderedKey = JSON.stringify(key);
          requireThat(previous === null || orderedKey > previous, 'duplicate or out-of-order snapshot record');
          previous = orderedKey;
          hash.update(JSON.stringify(record) + '\n');
          count++;
        }
        requireThat(count <= expected && (page.next === null || page[field].length === limit),
          'unexpected snapshot record count');
        after = page.next;
        yield page;
      } while (after !== null);
      requireThat(count === expected, 'snapshot traversal count mismatch');
      return { count, digest: hash.digest('hex') };
    }
  }

  function backup(destination) {
    const target = directory(destination);
    requireThat(readdirSync(target).length === 0, 'backup destination must be empty');
    // Keep recovery and writers out while copying the artifact set described by the snapshot.
    // Open a second read connection because VACUUM INTO cannot run inside a transaction.
    return transaction(() => {
      const known = verify();
      const backupFile = join(target, 'history.sqlite');
      const reader = new DatabaseSync(dbPath, { readOnly: true });
      try { reader.prepare('VACUUM INTO ?').run(backupFile); }
      finally { reader.close(); }
      const descriptor = openSync(backupFile, 'r+');
      try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
      const output = join(target, 'artifacts');
      mkdirSync(output);
      for (const { digest, size } of known) {
        durableWrite(join(output, digest), readFileSync(verifyArtifact(digest, size)));
      }
      return { artifacts: known.length };
    });
  }

  return { importBatch, freezeSnapshot, readSnapshot, readSnapshotAppearances, readSnapshotMappings, traverseVerifiedSnapshot, recover, backup,
    verifyIntegrity: () => transaction(() => ({ artifacts: verify().length })), close: () => db.close() };
}
