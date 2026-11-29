'use strict';

const {DatabaseSync} = require('node:sqlite');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {performance} = require('node:perf_hooks');
const {canonical, parse, plainPath, readBounded, requireThat, sha} = require('./format.cjs');
const {PLANS} = require('./transport.cjs');
const {validateIntent} = require('./selection.cjs');
const {requireOperationalRelease} = require('./release-fence.cjs');

const CAP = 6;
const SYNTHETIC_ID = 0x4e424137;
const GENUINE_ID = 0x4e424147;
const genuineDirectory = 'NBA-52D73-genuine-disabled';
const DAY = 86400000;
const WINDOW = 120000;
const GAP = 36 * 3600000;
const DRIFT = 3000;
const SNAPSHOT_AGE = 15 * 60000;
const CP_LIMIT = 8192;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const asDay = ms => new Date(ms).toISOString().slice(0, 10);
const period = ms => asDay(ms).slice(0, 7);
const validTime = ms => Number.isSafeInteger(ms) && ms >= 0 && ms < 4102444800000;
const active = ['RESERVED', 'ACTIVE'];
const allowanceExpiry = ms => Math.min(ms + SNAPSHOT_AGE,
  Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth() + 1, 1));
const SCHEMA = [
  "CREATE TABLE installation (id TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation > 0), revision INTEGER NOT NULL CHECK(revision > 0), wall INTEGER NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('DISABLED','ENABLED','SEALED')), quarantine INTEGER NOT NULL CHECK(quarantine IN (0,1)))",
  'CREATE TABLE daily (day TEXT PRIMARY KEY, reserved INTEGER NOT NULL CHECK(reserved BETWEEN 0 AND 6), conservative INTEGER NOT NULL DEFAULT 0 CHECK(conservative BETWEEN 0 AND reserved))',
  'CREATE TABLE allowance (period TEXT PRIMARY KEY, baseline INTEGER NOT NULL CHECK(baseline BETWEEN 0 AND 250), debit INTEGER NOT NULL CHECK(debit BETWEEN 0 AND baseline), as_of INTEGER NOT NULL, expires INTEGER NOT NULL CHECK(expires > as_of), current_snapshot INTEGER NOT NULL REFERENCES journal(revision))',
  "CREATE TABLE operation (id TEXT PRIMARY KEY, approval TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, mode TEXT NOT NULL CHECK(mode IN ('fresh','bound')), day TEXT NOT NULL REFERENCES daily(day), period TEXT NOT NULL REFERENCES allowance(period), slots INTEGER NOT NULL CHECK(slots IN (2,3)), generation INTEGER NOT NULL, owner TEXT NOT NULL, pid INTEGER NOT NULL, expiry INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('RESERVED','ACTIVE','COMPLETE','FAILED','AMBIGUOUS','CANCELLED')))",
  "CREATE UNIQUE INDEX singular_active ON operation ((1)) WHERE status IN ('ACTIVE','RESERVED')",
  "CREATE TABLE permit (id TEXT PRIMARY KEY, operation TEXT NOT NULL REFERENCES operation(id), ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 0 AND 3), profile TEXT NOT NULL CHECK(profile IN ('fixtures','scoreboard','catalogue','odds')), status TEXT NOT NULL CHECK(status IN ('ISSUED','BURNED','CONFIRMED','AMBIGUOUS','CANCELLED_UNUSED')), outcome TEXT, UNIQUE(operation,ordinal))",
  'CREATE TABLE observation (operation TEXT PRIMARY KEY REFERENCES operation(id), body TEXT NOT NULL, digest TEXT NOT NULL)',
  'CREATE TABLE journal (revision INTEGER PRIMARY KEY, kind TEXT NOT NULL, detail TEXT NOT NULL)',
  'CREATE TABLE checkpoint_history (revision INTEGER PRIMARY KEY REFERENCES journal(revision), body TEXT NOT NULL)',
  ...['journal', 'observation', 'checkpoint_history'].flatMap(table =>
    ['UPDATE', 'DELETE'].map(action =>
      'CREATE TRIGGER ' + table + '_' + action + ' BEFORE ' + action + ' ON ' + table +
      " BEGIN SELECT RAISE(ABORT, 'append only'); END"))
];

function openDb(file, existing) {
  if (existing) {
    plainPath(file, false);
    const journal = file + '-journal';
    if (fs.existsSync(journal)) plainPath(journal, false);
  }
  // mode=rw avoids creating a replacement if the checked file disappears.
  const databasePath = existing ? pathToFileURL(file).href + '?mode=rw' : file;
  const db = new DatabaseSync(databasePath, {enableForeignKeyConstraints: true, allowExtension: false, timeout: 1500});
  try {
    db.exec('PRAGMA busy_timeout=1500; PRAGMA synchronous=EXTRA; PRAGMA trusted_schema=OFF;');
    if (!existing) db.exec('PRAGMA journal_mode=DELETE;');
    requireThat(db.prepare('PRAGMA journal_mode').get().journal_mode === 'delete' &&
      db.prepare('PRAGMA synchronous').get().synchronous === 3 &&
      db.prepare('PRAGMA foreign_keys').get().foreign_keys === 1 &&
      db.prepare('PRAGMA trusted_schema').get().trusted_schema === 0, 'SQLITE_SETTINGS');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function atomic(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function scan(db) {
  const all = (table, key) => db.prepare('SELECT * FROM ' + table + ' ORDER BY ' + key + ' LIMIT 10001').all();
  const state = {
    installation: all('installation', 'id'), daily: all('daily', 'day'),
    allowance: all('allowance', 'period'), operation: all('operation', 'id'),
    permit: all('permit', 'operation, ordinal'), observation: all('observation', 'operation'),
    journal: all('journal', 'revision')
  };
  requireThat(Object.values(state).every(rows => rows.length <= 10000) &&
    state.installation.length === 1, 'LOCAL_STATE_LIMIT_OR_MISSING');
  return state;
}

function checkpoint(db) {
  const state = scan(db);
  const [meta] = state.installation;
  return {version: 1, id: meta.id, revision: meta.revision, generation: meta.generation,
    mode: meta.mode, wall: meta.wall, day: asDay(meta.wall), digest: sha(canonical(state))};
}

function remember(db, kind, detail) {
  const revision = db.prepare('SELECT revision FROM installation').get().revision;
  db.prepare('INSERT INTO journal VALUES (?,?,?)').run(revision, kind, canonical(detail));
  const cp = checkpoint(db);
  db.prepare('INSERT INTO checkpoint_history VALUES (?,?)').run(revision, canonical(cp));
  return cp;
}

function publish(db, folder, expected, fault) {
  atomic(db, () => {
    requireThat(canonical(checkpoint(db)) === canonical(expected), 'CHECKPOINT_REVISION_CHANGED');
    const temp = path.join(folder, 'checkpoint-' + randomUUID() + '.tmp');
    const final = path.join(folder, 'checkpoint.json');
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, canonical(expected) + '\n', 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // A failed publication leaves forensic material. Never reuse a temp file.
    fault('before-checkpoint-rename');
    if (fs.existsSync(final)) plainPath(final, false);
    fs.renameSync(temp, final);
    fault('after-checkpoint-rename');
    requireThat(canonical(parse(readBounded(final, CP_LIMIT), CP_LIMIT).data) === canonical(expected),
      'CHECKPOINT_READBACK_FAILED');
  });
}

function readCheckpoint(folder) {
  const parsed = parse(readBounded(path.join(folder, 'checkpoint.json'), CP_LIMIT), CP_LIMIT).data;
  requireThat(parsed.version === 1 && uuid.test(parsed.id) && Number.isSafeInteger(parsed.revision) &&
    parsed.revision > 0 && digest.test(parsed.digest), 'INVALID_CHECKPOINT');
  return parsed;
}

function processStopped(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

function initializeState(location, now, precreated, synthetic) {
  requireThat(validTime(now), 'INVALID_CLOCK');
  const folder = path.resolve(location);
  plainPath(path.dirname(folder), true);
  if (precreated) {
    plainPath(folder, true);
    requireThat(fs.readdirSync(folder).length === 0, 'STATE_DIRECTORY_NOT_EMPTY');
  } else {
    fs.mkdirSync(folder, {mode: 0o700});
  }
  const dbPath = path.join(folder, 'collector.sqlite');
  fs.closeSync(fs.openSync(dbPath, 'wx', 0o600));
  const db = openDb(dbPath, false);
  try {
    const cp = atomic(db, () => {
      db.exec(SCHEMA.join(';\n') + '; PRAGMA user_version=1; PRAGMA application_id=' + (synthetic ? SYNTHETIC_ID : GENUINE_ID) + ';');
      db.prepare("INSERT INTO installation VALUES (?,1,1,?,'DISABLED',0)").run(randomUUID(), now);
      return remember(db, 'INITIALIZED', {syntheticOnly: synthetic});
    });
    publish(db, folder, cp, () => {});
    return cp;
  } finally { db.close(); }
}

function initialize(location, now = Date.now(), precreated = false) {
  return initializeState(location, now, precreated, true);
}

function initializeGenuine(location, now = Date.now(), precreated = false) {
  requireThat(path.basename(path.resolve(location)) === genuineDirectory, 'GENUINE_STATE_DIRECTORY_REQUIRED');
  return initializeState(location, now, precreated, false);
}

function openInstallation(location, options, synthetic) {
  const folder = plainPath(location, true);
  const db = openDb(path.join(folder, 'collector.sqlite'), true);
  const wall = options.wall ?? Date.now;
  const elapsed = options.elapsed ?? (() => performance.now());
  const fault = options.fault ?? (() => {});
  const nonce = randomUUID();
  const baseWall = wall();
  const baseElapsed = elapsed();
  let lastElapsed = baseElapsed;
  let lastWall = baseWall;
  let poisoned = false;
  // Explicit recovery is a terminal seal in the mock build.
  let grant = null;
  let dispatched = null;
  let detached = null;
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const meta = () => get('SELECT * FROM installation');
  const operation = id => get('SELECT * FROM operation WHERE id=?', id);
  const permit = (id, ordinal) => get('SELECT * FROM permit WHERE operation=? AND ordinal=?', id, ordinal);
  const currentActive = () => get("SELECT * FROM operation WHERE status IN ('RESERVED','ACTIVE')");
  try {
    requireThat(get('PRAGMA user_version').user_version === 1 &&
      get('PRAGMA application_id').application_id === (synthetic ? SYNTHETIC_ID : GENUINE_ID) &&
      get('SELECT detail FROM journal WHERE revision=1 AND kind=\'INITIALIZED\'')?.detail === canonical({syntheticOnly: synthetic}) &&
      db.prepare('PRAGMA integrity_check(1)').all().every(row => row.integrity_check === 'ok') &&
      db.prepare('PRAGMA foreign_key_check').all().length === 0, 'SQLITE_INTEGRITY');
  } catch (error) {
    db.close();
    throw error;
  }

  function stateMatch(allowRecovery = false) {
    const onDisk = readCheckpoint(folder);
    const cp = checkpoint(db);
    const latest = get('SELECT body FROM checkpoint_history WHERE revision=?', cp.revision);
    requireThat(latest?.body === canonical(cp), 'SQLITE_CHECKPOINT_INTEGRITY');
    if (canonical(cp) === canonical(onDisk)) return {cp, interrupted: false};
    const prior = get('SELECT body FROM checkpoint_history WHERE revision=?', onDisk.revision);
    requireThat(allowRecovery && cp.id === onDisk.id && cp.revision === onDisk.revision + 1 &&
      prior?.body === canonical(onDisk), 'CHECKPOINT_MISMATCH');
    return {cp, interrupted: true};
  }

  function tick(previous, allowGap = false) {
    const now = wall();
    const mono = elapsed();
    requireThat(validTime(now) && now >= previous && now >= lastWall &&
      Number.isFinite(mono) && mono >= lastElapsed && Number.isFinite(baseElapsed) &&
      Math.abs(now - baseWall - (mono - baseElapsed)) <= DRIFT &&
      (allowGap || now - previous <= GAP), 'CLOCK_ANOMALY');
    lastElapsed = mono;
    lastWall = now;
    return now;
  }

  function clockSeal() {
    grant = null;
    detached = null;
    dispatched = null;
    poisoned = true;
    try {
      const cp = atomic(db, () => {
        const {cp: current} = stateMatch();
        if (current.mode === 'SEALED') return null;
        // Journal against the last durable wall tick. Untrusted clock input
        // cannot advance the checkpoint or open a quota window.
        run("UPDATE installation SET mode='SEALED', generation=generation+1, revision=revision+1, quarantine=1");
        return remember(db, 'CLOCK_ANOMALY_SEALED', {lastAcceptedUtc: current.wall});
      });
      if (cp) publish(db, folder, cp, () => {});
    } catch {
      // A conspicuously inconsistent checkpoint also blocks fresh dispatch.
    }
  }

  function protectedRead(work) {
    try { return atomic(db, work); }
    catch (error) {
      if (error.code === 'CLOCK_ANOMALY') clockSeal();
      throw error;
    }
  }

  function mutate(kind, work, opts = {}) {
    requireThat(!poisoned, 'STATE_HANDLE_FENCED');
    let committed = false;
    let commitStarted = false;
    try {
      const {cp, result} = atomic(db, () => {
        const match = stateMatch(opts.recover);
        const before = meta();
        const now = tick(before.wall, opts.recover);
        const result = work(before, now, match.interrupted);
        run('UPDATE installation SET revision=revision+1, wall=?', now);
        const cp = remember(db, kind, result.audit);
        fault(kind + ':before-commit');
        commitStarted = true;
        return {cp, result: result.value};
      });
      committed = true;
      fault(kind + ':after-commit');
      publish(db, folder, cp, phase => fault(kind + ':' + phase));
      fault(kind + ':before-ack');
      return result;
    } catch (error) {
      if (commitStarted || committed) {
        poisoned = true;
        grant = null;
        detached = null;
        requireThat(false, 'UNCERTAIN_COMMIT_OR_CHECKPOINT');
      }
      if (error.code === 'CLOCK_ANOMALY') clockSeal();
      throw error;
    }
  }

  function refreshAllowance(snapshot, now) {
    requireThat(snapshot && Object.keys(snapshot).sort().join('|') === 'account|asOf|expires|period|remaining|synthetic' &&
      snapshot.synthetic === synthetic && snapshot.account === (synthetic ? 'synthetic-free' : 'genuine-free') &&
      snapshot.period === period(now) && snapshot.asOf === now &&
      Number.isInteger(snapshot.remaining) && snapshot.remaining >= 0 &&
      snapshot.remaining <= 250 && (synthetic ? snapshot.expires === allowanceExpiry(now) :
        validTime(snapshot.expires) && snapshot.expires > now && snapshot.expires <= allowanceExpiry(now)), 'INVALID_ALLOWANCE_SNAPSHOT');
    const old = get('SELECT * FROM allowance WHERE period=?', snapshot.period);
    const available = old ? Math.min(snapshot.remaining, old.baseline - old.debit) : snapshot.remaining;
    const revision = get('SELECT revision FROM installation').revision + 1;
    // The journal row is inserted in the same transaction.
    db.exec('PRAGMA defer_foreign_keys=ON');
    run('INSERT INTO allowance VALUES (?,?,0,?,?,?) ON CONFLICT(period) DO UPDATE SET baseline=excluded.baseline,debit=0,as_of=excluded.as_of,expires=excluded.expires,current_snapshot=excluded.current_snapshot',
      snapshot.period, available, snapshot.asOf, snapshot.expires, revision);
    return {period: snapshot.period, externallyReported: snapshot.remaining, available, expires: snapshot.expires};
  }

  function activate(confirmed, snapshot) {
    requireThat(synthetic && confirmed === 'ACTIVATE SYNTHETIC', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('ACTIVATED', (m, now) => {
      requireThat(m.mode === 'DISABLED' && !m.quarantine && !currentActive(), 'ACTIVATION_DENIED');
      const audit = refreshAllowance(snapshot(now), now);
      run("UPDATE installation SET mode='ENABLED', generation=generation+1");
      return {audit, value: audit};
    });
  }

  function armGenuine(confirmed, packet) {
    requireOperationalRelease();
    requireThat(!synthetic && confirmed === 'ARM APPROVED GENUINE TRIAL', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('GENUINE_ARMED', (m, now) => {
      const {verifyOperationalIntake} = require('./operational-intake.cjs');
      const approved = verifyOperationalIntake(packet, false, now);
      requireThat(m.mode === 'DISABLED' && !m.quarantine && approved.approval.installationId === m.id,
        'OPERATIONAL_INSTALLATION_MISMATCH');
      const audit = refreshAllowance({synthetic:false, account:'genuine-free', period:period(now),
        asOf:now, expires:Math.min(approved.limits.expiresAt,allowanceExpiry(now)),
        remaining:approved.limits.remaining}, now);
      run("UPDATE installation SET mode='ENABLED', generation=generation+1");
      return {audit:{...audit,attestation:approved.limits.evidenceDigest},value:audit};
    });
  }

  function updateAllowance(confirmed, snapshot) {
    requireThat(synthetic && confirmed === 'REFRESH SYNTHETIC', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('ALLOWANCE_REFRESHED', (m, now) => {
      requireThat(m.mode === 'ENABLED' && !m.quarantine && !currentActive(), 'ALLOWANCE_UPDATE_DENIED');
      const audit = refreshAllowance(snapshot(now), now);
      return {audit, value: audit};
    });
  }

  function reserve(approval, intent, confirmed, limits = null) {
    if (!synthetic) requireOperationalRelease();
    requireThat(confirmed === (synthetic ? 'RUN SYNTHETIC' : 'RUN APPROVED GENUINE TRIAL') && uuid.test(approval) && intent?.synthetic === synthetic &&
      Object.hasOwn(PLANS, intent.mode), 'INVALID_APPROVAL');
    validateIntent(intent, synthetic);
    return mutate('RESERVED', (m, now) => {
      requireThat(m.mode === 'ENABLED' && !m.quarantine, 'COLLECTOR_DISABLED_OR_SEALED');
      requireThat(!get('SELECT id FROM operation WHERE approval=?', approval), 'DUPLICATE_APPROVAL');
      requireThat(!currentActive(), 'OPERATION_ACTIVE');
      const d = asDay(now);
      const end = Date.parse(d + 'T00:00:00.000Z') + DAY;
      const plan = PLANS[intent.mode];
      const slots = plan.filter(profile => profile !== 'scoreboard').length;
      requireThat(validTime(intent.approvedAt) && intent.approvedAt <= now &&
        asDay(intent.approvedAt) === d && validTime(intent.expiry) &&
        now < intent.expiry && intent.expiry - intent.approvedAt <= WINDOW &&
        end - now > WINDOW && validTime(intent.start) && now < intent.start - 300000 &&
        (intent.mode === 'fresh' ? intent.espnApproval === true : intent.espnApproval === false),
      'APPROVAL_OR_UTC_WINDOW');
      const expiry = Math.min(intent.expiry, intent.start - 300000, end - 35000);
      if (limits) requireThat(Number.isInteger(limits.remaining) && limits.remaining >= slots &&
        Number.isInteger(limits.carryIn) && limits.carryIn >= 0 && limits.carryIn <= CAP &&
        validTime(limits.expiresAt) && limits.expiresAt >= expiry && digest.test(limits.evidenceDigest), 'OPERATIONAL_QUOTA_ATTESTATION');
      const p = get('SELECT * FROM allowance WHERE period=?', period(now));
      requireThat(p && now >= p.as_of && now < p.expires && p.baseline - p.debit >= slots,
        'SUBSCRIPTION_HEADROOM_UNKNOWN_OR_INSUFFICIENT');
      run('INSERT OR IGNORE INTO daily(day,reserved) VALUES (?,0)', d);
      if (limits) {
        const existing = get('SELECT conservative FROM daily WHERE day=?', d).conservative;
        const extra = Math.max(0, limits.carryIn - existing);
        requireThat(run('UPDATE daily SET reserved=reserved+?,conservative=conservative+? WHERE day=? AND reserved+?<=?',
          extra, extra, d, extra, CAP).changes === 1, 'DAILY_CAP');
        requireThat(limits.remaining - p.debit >= slots, 'OPERATIONAL_SUBSCRIPTION_HEADROOM');
      }
      requireThat(run('UPDATE daily SET reserved=reserved+? WHERE day=? AND reserved+?<=?',
        slots, d, slots, CAP).changes === 1, 'DAILY_CAP');
      run('UPDATE allowance SET debit=debit+? WHERE period=?', slots, p.period);
      const scope = canonical(intent);
      const id = sha(canonical([1, m.id, m.generation, approval, sha(scope)]));
      run("INSERT INTO operation VALUES (?,?,?,?,?,?,?,?,?,?,?,'RESERVED')",
        id, approval, scope, intent.mode, d, p.period, slots, m.generation, nonce, process.pid, expiry);
      for (const [ordinal, profile] of plan.entries()) {
        run("INSERT INTO permit VALUES (?,?,?,?,'ISSUED',NULL)", randomUUID(), id, ordinal, profile);
      }
      return {audit: {id, slots, utcDay: d, scopeDigest: sha(scope), ...(limits ? {attestation: limits.evidenceDigest} : {})}, value: id};
    });
  }

  function assertExecutor(id, m, now) {
    const op = operation(id);
    requireThat(op && active.includes(op.status) && op.owner === nonce &&
      m.mode === 'ENABLED' && m.generation === op.generation &&
      op.day === asDay(now) && now < op.expiry, 'EXECUTION_FENCED');
    const p = get('SELECT * FROM allowance WHERE period=?', op.period);
    requireThat(p && p.period === period(now) && now >= p.as_of && now < p.expires,
      'EXECUTION_ALLOWANCE_EXPIRED');
    return op;
  }

  function burn(id, ordinal, profile) {
    requireThat(grant === null && dispatched === null && detached === null, 'GRANT_NOT_CONSUMED');
    const result = mutate('BURNED', (m, now) => {
      const op = assertExecutor(id, m, now);
      const slot = permit(id, ordinal);
      requireThat(Number.isInteger(ordinal) && slot?.profile === profile &&
        PLANS[op.mode][ordinal] === profile && slot.status === 'ISSUED' &&
        !get("SELECT 1 FROM permit WHERE operation=? AND ordinal<? AND status!='CONFIRMED'", id, ordinal),
      'INVALID_PERMIT');
      requireThat(run("UPDATE permit SET status='BURNED' WHERE id=? AND status='ISSUED'", slot.id).changes === 1,
        'DUPLICATE_PERMIT');
      run("UPDATE operation SET status='ACTIVE' WHERE id=?", id);
      return {audit: {id, ordinal, profile, permit: slot.id}, value: {permit: slot.id, expires: op.expiry}};
    });
    grant = {id, ordinal, profile, ...result};
    return Object.freeze({...grant});
  }

  // Offline candidate authority. The CLI composition never calls this method.
  // Credential acquisition and the adapter run outside any SQLite transaction.
  function prepareDetached(authorization) {
    requireThat(grant && authorization && canonical(grant) === canonical(authorization) &&
      !poisoned && detached === null, 'NO_FRESH_BURN');
    const once = grant;
    grant = null;
    detached = once;
    let checked = false;
    let startUncertain = false;
    let terminal = false;

    function checkScope(profile, fixtureStart, m, now) {
      requireThat(!poisoned && profile === once.profile, 'EXECUTION_FENCED');
      const op = assertExecutor(once.id, m, now);
      const slot = permit(once.id, once.ordinal);
      const intent = JSON.parse(op.scope);
      const reservation = get('SELECT reserved FROM daily WHERE day=?', op.day);
      const allowance = get('SELECT debit FROM allowance WHERE period=?', op.period);
      requireThat(reservation?.reserved >= op.slots && reservation.reserved <= CAP &&
        allowance?.debit >= op.slots, 'EXECUTION_FENCED');
      requireThat(slot?.id === once.permit && slot.status === 'BURNED' &&
        fixtureStart === intent.start && now < intent.start - 300000, 'EXECUTION_FENCED');
      return op.expiry - now;
    }

    return Object.freeze({
      check(profile, fixtureStart) {
        requireThat(detached === once && !checked, 'NO_FRESH_BURN');
        checked = true;
        return protectedRead(() => {
          stateMatch();
          const m = meta();
          return checkScope(profile, fixtureStart, m, tick(m.wall));
        });
      },
      start(profile, fixtureStart) {
        if (detached !== once || !checked) return {status: 'NOT_STARTED'};
        detached = null;
        startUncertain = true;
        try {
          mutate('DETACHED_SEND_STARTED', (m, now) => {
            checkScope(profile, fixtureStart, m, now);
            return {audit: {id: once.id, ordinal: once.ordinal, permit: once.permit, profile}};
          });
        } catch (error) {
          if (error.code === 'EXECUTION_FENCED') {
            startUncertain = false;
            return {status: 'NOT_STARTED'};
          }
          throw error;
        }
        // At this point a concurrent seal can fence further work, but must
        // treat this start marker as a possible send. Readback cannot replay it.
        const budgetMs = protectedRead(() => {
          stateMatch();
          const m = meta();
          return checkScope(profile, fixtureStart, m, tick(m.wall));
        });
        dispatched = once;
        return {status: 'STARTED', budgetMs};
      },
      stop(status) {
        requireThat(checked && !terminal && ['NOT_STARTED','AMBIGUOUS'].includes(status),
          'INVALID_DETACHED_OUTCOME');
        terminal = true;
        if (detached === once) detached = null;
        if (dispatched === once) dispatched = null;
        const uncertain = startUncertain || status === 'AMBIGUOUS';
        return mutate('DETACHED_SEND_STOPPED', () => {
          const op = operation(once.id);
          const slot = permit(once.id, once.ordinal);
          requireThat(op?.owner === nonce && active.includes(op.status) &&
            slot?.id === once.permit && slot.status === 'BURNED', 'EXECUTION_FENCED');
          // Known local cancellation keeps the original durable burn and quota
          // debit, but this permit can no longer dispatch.
          if (!uncertain) {
            run("UPDATE permit SET status='CANCELLED_UNUSED' WHERE id=?", slot.id);
          }
          const audit = stopOperation(op, 'CANCELLED',
            uncertain ? 'DETACHED_OUTCOME_AMBIGUOUS' : 'DETACHED_CANCELLED_BEFORE_START');
          return {audit, value: audit};
        });
      }
    });
  }

  function dispatchMock(authorization, adapter) {
    requireThat(grant && authorization && canonical(grant) === canonical(authorization) && !poisoned,
      'NO_FRESH_BURN');
    const once = grant;
    grant = null;
    // The synchronous mock starts under the same lock used by seal. Admission
    // is linearized here. This lock is not designed to span future real I/O.
    const result = protectedRead(() => {
      stateMatch();
      const m = meta();
      const now = tick(m.wall);
      const op = assertExecutor(once.id, m, now);
      const slot = permit(once.id, once.ordinal);
      requireThat(slot?.id === once.permit && slot.status === 'BURNED', 'EXECUTION_FENCED');
      requireThat(typeof adapter === 'function', 'INVALID_MOCK_ADAPTER');
      return adapter({at: now, budgetMs: op.expiry - now});
    });
    dispatched = once;
    return result;
  }

  function confirm(id, ordinal, sourceDigest, observation) {
    requireThat(digest.test(sourceDigest), 'INVALID_SOURCE_DIGEST');
    const result = mutate('CONFIRMED', (m, now) => {
      const op = assertExecutor(id, m, now);
      const slot = permit(id, ordinal);
      requireThat(slot?.status === 'BURNED' && dispatched?.id === id && dispatched.ordinal === ordinal &&
        dispatched.permit === slot.id, 'NO_DISPATCH_TO_CONFIRM');
      const final = ordinal === PLANS[op.mode].length - 1;
      requireThat(final === Boolean(observation), 'EVIDENCE_SEQUENCE_MISMATCH');
      run("UPDATE permit SET status='CONFIRMED', outcome=? WHERE id=?", sourceDigest, slot.id);
      if (final) {
        requireThat(observation.synthetic === synthetic && canonical(observation.scope) === op.scope && observation.sources.odds === sourceDigest,
          'EVIDENCE_SCOPE_MISMATCH');
        const body = canonical(observation);
        run('INSERT INTO observation VALUES (?,?,?)', id, body, sha(body));
        run("UPDATE operation SET status='COMPLETE' WHERE id=?", id);
      }
      return {audit: {id, ordinal, sourceDigest, final}, value: final};
    });
    dispatched = null;
    return result;
  }

  function stopOperation(op, outcome, reason) {
    const burned = db.prepare("SELECT * FROM permit WHERE operation=? AND status='BURNED'").all(op.id);
    const unused = get("SELECT count(*) AS count FROM permit WHERE operation=? AND status='ISSUED' AND profile!='scoreboard'", op.id).count;
    if (burned.length) {
      run("UPDATE permit SET status='AMBIGUOUS', outcome=? WHERE operation=? AND status='BURNED'", reason, op.id);
      outcome = 'AMBIGUOUS';
    }
    run("UPDATE permit SET status='CANCELLED_UNUSED' WHERE operation=? AND status='ISSUED'", op.id);
    // Unburned slots are positively known locally. Continuing to charge them
    // to the subscription is conservative and keeps rebaselining simple.
    run('UPDATE operation SET status=? WHERE id=?', outcome, op.id);
    return {id: op.id, status: outcome, reason, unusedProviderPermits: unused,
      ambiguous: burned.map(row => row.ordinal)};
  }

  function fail(id, reason = 'MOCK_RESULT_INVALID', responseDigest = null) {
    requireThat(['MOCK_RESULT_INVALID', 'MOCK_TIMEOUT', 'MOCK_REJECTED', 'OPERATIONAL_VALIDATION_FAILED'].includes(reason) &&
      (responseDigest === null || digest.test(responseDigest)), 'INVALID_FAILURE_CATEGORY');
    grant = null;
    detached = null;
    dispatched = null;
    return mutate('ATTEMPT_STOPPED', (m, now) => {
      const op = assertExecutor(id, m, now);
      if (responseDigest) {
        requireThat(run("UPDATE permit SET status='CONFIRMED', outcome=? WHERE operation=? AND status='BURNED'",
          responseDigest, id).changes === 1, 'NO_DISPATCH_TO_CONFIRM');
      }
      const audit = stopOperation(op, 'FAILED', reason);
      return {audit, value: audit};
    });
  }

  function seal(confirmed) {
    requireThat(confirmed === 'SEAL SYNTHETIC', 'OWNER_CONFIRMATION_REQUIRED');
    grant = null;
    detached = null;
    return mutate('SEALED', (m, now) => {
      const op = currentActive();
      run("UPDATE installation SET mode='SEALED', generation=generation+1");
      const audit = {at: now, active: op?.id ?? null};
      return {audit, value: audit};
    });
  }

  function recover(confirmed) {
    requireThat(confirmed === 'RECOVER AND SEAL', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('RECOVERY_SEALED', (m, now, interrupted) => {
      const op = currentActive();
      requireThat(!op || processStopped(op.pid), 'EXECUTOR_STILL_PRESENT');
      const gap = now - m.wall > GAP;
      const audit = {interrupted, gap, recovered: op ? stopOperation(op, 'CANCELLED', 'RECOVERY') : null};
      if (interrupted || gap) {
        const day = asDay(now);
        run('INSERT OR IGNORE INTO daily(day,reserved) VALUES (?,0)', day);
        run('UPDATE daily SET conservative=conservative+?-reserved, reserved=? WHERE day=?', CAP, CAP, day);
      }
      run("UPDATE installation SET mode='SEALED', generation=generation+1, quarantine=?",
        Number(interrupted || gap || m.quarantine === 1));
      return {audit, value: audit};
    }, {recover: true});
  }

  function read() {
    return protectedRead(() => {
      stateMatch();
      const m = meta();
      const now = tick(m.wall);
      const rows = scan(db);
      const day = asDay(now);
      const p = rows.allowance.find(row => row.period === period(now) && now >= row.as_of && now < row.expires);
      return {rows, status: {syntheticOnly: synthetic, installation: m.mode, utcDay: day,
        reserved: rows.daily.find(row => row.day === day)?.reserved ?? 0,
        cap: CAP, active: currentActive()?.id ?? null, headroom: p ? p.baseline - p.debit : null,
        snapshotAsOf: p?.as_of ?? null, snapshotExpires: p?.expires ?? null,
        snapshotFresh: Boolean(p), quarantined: Boolean(m.quarantine)}};
    });
  }

  function watchFence(id, notify) {
    const watcher = fs.watch(folder, {persistent: false}, (_, name) => {
      if (name != null && name.toString() !== 'checkpoint.json') return;
      try {
        protectedRead(() => {
          stateMatch();
          const m = meta();
          assertExecutor(id, m, tick(m.wall));
        });
      } catch { notify(); }
    });
    watcher.on('error', notify);
    return () => watcher.close();
  }

  return {classification: synthetic ? 'SYNTHETIC' : 'GENUINE', watchFence, activate, armGenuine, burn, close: () => db.close(), confirm, dispatchMock, fail, read,
    prepareDetached, recover, reserve, seal, updateAllowance};
}

function syntheticSnapshot(now, remaining = 250) {
  return {synthetic: true, account: 'synthetic-free', period: period(now), asOf: now,
    expires: allowanceExpiry(now), remaining};
}

function openState(location, options = {}) {
  return openInstallation(location, options, true);
}

function openGenuineState(location, options = {}) {
  requireThat(path.basename(path.resolve(location)) === genuineDirectory, 'GENUINE_STATE_DIRECTORY_REQUIRED');
  return openInstallation(location, options, false);
}

module.exports = {asDay, initialize, initializeGenuine, openState, openGenuineState, syntheticSnapshot};
