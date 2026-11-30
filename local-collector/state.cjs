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
const {ACQUISITION,isAcquisition,validateAcquisitionScope,verifyAcquisition,validateSourceRecord} = require('./source-acquisition.cjs');
const {verifyOperationalIntake} = require('./operational-intake.cjs');

const genuineHandles = new WeakMap();
const purposeFor = mode => mode === 'bootstrap' ? 'BOOTSTRAP' : isAcquisition(mode) ? 'SOURCE_ACQUISITION' : 'OBSERVATION';
const CAP = 6;
const SYNTHETIC_ID = 0x4e424137;
const GENUINE_ID = 0x4e424147;
const RELEASE_REHEARSAL_ID = 0x4e424152;
const {verifyAuthority} = require('./evidence-authority.cjs');
const planFor = mode => isAcquisition(mode) ? ACQUISITION[mode] : PLANS[mode];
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

const RELEASE_SCHEMA = [
  ...SCHEMA.map(sql => sql.replace("mode IN ('fresh','bound')",
    "mode IN ('fresh','bound','source-odds','source-catalogue-odds','bootstrap')").replace('slots IN (2,3)','slots IN (1,2,3)')),
  'CREATE TABLE workflow (id INTEGER PRIMARY KEY CHECK(id=1), source_used INTEGER NOT NULL, observation_used INTEGER NOT NULL, purpose TEXT, approval TEXT, scope TEXT, limits TEXT, installation TEXT, generation INTEGER, expiry INTEGER, operation TEXT REFERENCES operation(id))',
  'CREATE TABLE source_artifact (operation TEXT REFERENCES operation(id), ordinal INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(operation,ordinal))',
  "CREATE TRIGGER source_artifact_no_update BEFORE UPDATE ON source_artifact BEGIN SELECT RAISE(ABORT, 'append only'); END",
  "CREATE TRIGGER source_artifact_no_delete BEFORE DELETE ON source_artifact BEGIN SELECT RAISE(ABORT, 'append only'); END"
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
  if (db.prepare('PRAGMA user_version').get().user_version === 2) {
    state.workflow = all('workflow','id');
    state.sourceArtifacts = all('source_artifact','operation,ordinal');
    requireThat(state.workflow.length === 1, 'LOCAL_WORKFLOW_MISSING');
  }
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

function initializeState(location, now, precreated, synthetic, releaseWorkflow = false, installation = randomUUID()) {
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
      const app = synthetic ? (releaseWorkflow ? RELEASE_REHEARSAL_ID : SYNTHETIC_ID) : GENUINE_ID;
      db.exec((releaseWorkflow ? RELEASE_SCHEMA : SCHEMA).join(';\n') + '; PRAGMA user_version=' +
        (releaseWorkflow ? 2 : 1) + '; PRAGMA application_id=' + app + ';');
      if (releaseWorkflow) db.exec('INSERT INTO workflow (id,source_used,observation_used) VALUES (1,0,0)');
      db.prepare("INSERT INTO installation VALUES (?,1,1,?,'DISABLED',0)").run(installation, now);
      return remember(db, 'INITIALIZED', {syntheticOnly: synthetic, ...(releaseWorkflow ? {releaseWorkflow:true} : {})});
    });
    publish(db, folder, cp, () => {});
    return cp;
  } finally { db.close(); }
}

function initialize(location, now = Date.now(), precreated = false) {
  return initializeState(location, now, precreated, true);
}

function initializeGenuine(location, now = Date.now(), precreated = false, capability) {
  const release = requireOperationalRelease(capability,undefined,'INIT');
  requireThat(path.basename(path.resolve(location)) === genuineDirectory, 'GENUINE_STATE_DIRECTORY_REQUIRED');
  return initializeState(location, now, precreated, false, true,release.installation);
}

function openInstallation(location, options, synthetic, releaseWorkflow = false) {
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
  let executorPacket = null;
  let detached = null;
  let dispatchClaimed = false;
  let scopedRelease;
  const grantScoped = !synthetic || typeof options.releaseCheck === 'function';
  const grantKinds = new Set(['RELEASE_ARMED','RESERVED','BURNED','DETACHED_SEND_STARTED',
    'CONFIRMED','UNREVIEWED_SOURCE_SAVED','ATTEMPT_STOPPED','SEALED','RECOVERY_SEALED','RELEASE_GRANT_REVOKED']);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const meta = () => get('SELECT * FROM installation');
  const operation = id => get('SELECT * FROM operation WHERE id=?', id);
  const permit = (id, ordinal) => get('SELECT * FROM permit WHERE operation=? AND ordinal=?', id, ordinal);
  const currentActive = () => get("SELECT * FROM operation WHERE status IN ('RESERVED','ACTIVE')");
  try {
    requireThat(get('PRAGMA user_version').user_version === (releaseWorkflow ? 2 : 1) &&
      get('PRAGMA application_id').application_id === (synthetic ? (releaseWorkflow ? RELEASE_REHEARSAL_ID : SYNTHETIC_ID) : GENUINE_ID) &&
      get('SELECT detail FROM journal WHERE revision=1 AND kind=\'INITIALIZED\'')?.detail === canonical({syntheticOnly: synthetic, ...(releaseWorkflow ? {releaseWorkflow:true} : {})}) &&
      (options.expectedInstallation === undefined || meta().id === options.expectedInstallation) &&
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

  function observeGrant(m) {
    const entry = get("SELECT detail FROM journal WHERE kind IN ('RELEASE_GRANT_LIFECYCLE','RELEASE_GRANT_REVOKED') OR (kind='RECOVERY_SEALED' AND json_type(detail,'$.recoveryGrant')='object') ORDER BY revision DESC LIMIT 1");
    const details = entry && JSON.parse(entry.detail);
    const previous = (details?.recoveryGrant ?? details)?.active ?? null;
    const retired = grant => get("SELECT 1 FROM journal WHERE (kind IN ('RELEASE_GRANT_LIFECYCLE','RELEASE_GRANT_REVOKED') AND (json_extract(detail,'$.retired.pin')=? OR json_extract(detail,'$.retired.id')=?)) OR (kind='RECOVERY_SEALED' AND (json_extract(detail,'$.recoveryGrant.retired.pin')=? OR json_extract(detail,'$.recoveryGrant.retired.id')=?))",grant.pin,grant.id,grant.pin,grant.id);
    let release;
    try {
      release = synthetic ? options.releaseCheck(m.id) : requireOperationalRelease(options.capability,m.id);
    } catch (error) {
      const ended = error.retiredGrant;
      if (!ended || !digest.test(ended.pin) || !uuid.test(ended.id) || retired(ended)) throw error;
      return {audit:{active:previous?.pin === ended.pin ? null : previous,retired:ended},denied:error};
    }
    const current = {id:release.grant,pin:release.grantPin};
    requireThat(uuid.test(current.id) && digest.test(current.pin),'RELEASE_GRANT_INVALID');
    requireThat(!retired(current),'RELEASE_GRANT_RETIRED');
    if (previous?.pin !== current.pin) {
      requireThat(previous?.id !== current.id,'RELEASE_GRANT_SUPERSEDED');
      return {release,audit:{active:current,retired:previous}};
    }
    return {release};
  }

  function mutate(kind, work, opts = {}) {
    requireThat(!poisoned, 'STATE_HANDLE_FENCED');
    let committed = false;
    let commitStarted = false;
    let outcome;
    try {
      outcome = atomic(db, () => {
        const match = stateMatch(opts.recover);
        const before = meta();
        const now = tick(before.wall, opts.recover);
        const observed = grantScoped && (opts.observe || grantKinds.has(kind)) ? observeGrant(before) : {};
        const recoveryGrant = match.interrupted && observed.audit && !observed.denied;
        const transition = observed.audit && !recoveryGrant;
        const event = transition ? 'RELEASE_GRANT_LIFECYCLE' : kind;
        let result;
        if (transition) {
          requireThat(!match.interrupted,'CHECKPOINT_MISMATCH');
          result = observed;
        } else {
          scopedRelease = observed.release;
          try { result = work(before,now,match.interrupted); }
          finally { scopedRelease = undefined; }
          if (opts.observe) return {result};
          if (recoveryGrant) result.audit.recoveryGrant = observed.audit;
        }
        run('UPDATE installation SET revision=revision+1, wall=?', now);
        const cp = remember(db,event,result.audit);
        fault(event + ':before-commit');
        commitStarted = true;
        return {cp,event,result:result.value,recheck:!!transition,denied:observed.denied};
      });
      if (outcome.cp) {
        committed = true;
        fault(outcome.event + ':after-commit');
        publish(db,folder,outcome.cp,phase=>fault(outcome.event + ':' + phase));
        fault(outcome.event + ':before-ack');
      }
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
    if (outcome.denied) throw outcome.denied;
    if (outcome.recheck) {
      requireThat(!opts.rechecked,'RELEASE_GRANT_UNSTABLE');
      return mutate(kind,work,{...opts,rechecked:true});
    }
    return outcome.result;
  }

  function grantRead(work) {
    return grantScoped ? mutate(null,work,{observe:true}) : protectedRead(work);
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
    requireThat(!releaseWorkflow && synthetic && confirmed === 'ACTIVATE SYNTHETIC', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('ACTIVATED', (m, now) => {
      requireThat(m.mode === 'DISABLED' && !m.quarantine && !currentActive(), 'ACTIVATION_DENIED');
      const audit = refreshAllowance(snapshot(now), now);
      run("UPDATE installation SET mode='ENABLED', generation=generation+1");
      return {audit, value: audit};
    });
  }

  // The first immutable arm journal entry is covered by the database checkpoint.
  // A pre-continuity arm has no proven history and cannot authorize new work.
  function checkContinuity(packet, firstArmAllowed = false) {
    const c = packet.cutover;
    const binding = {
      version:1, installation:meta().id, namespace:packet.class,
      policy:c.policy ?? 'STRICT_EXCLUSION',
      release:options.authority?.release ?? null,
      event:c.history?.event ?? c.cutoffAt,
      digest:c.history ? sha(canonical(c.history)) : c.providerCutoffDigest
    };
    const first = get("SELECT detail FROM journal WHERE kind='RELEASE_ARMED' ORDER BY revision LIMIT 1");
    if (first) {
      const established = JSON.parse(first.detail).continuity;
      requireThat(established && canonical(established) === canonical(binding),'CUTOFF_CONTINUITY_MISMATCH');
    } else {
      requireThat(firstArmAllowed && !get('SELECT id FROM operation LIMIT 1'),'CUTOFF_BINDING_MISSING');
    }
    return binding;
  }

  function checkRelease(purpose) {
    if (!grantScoped) return undefined;
    requireThat(scopedRelease && scopedRelease.purposes.includes(purpose),'RELEASE_GRANT_SCOPE_MISMATCH');
    return scopedRelease;
  }

  function checkArmedRelease(purpose) {
    const release = checkRelease(purpose);
    if (release) {
      const entry = get("SELECT detail FROM journal WHERE kind='RELEASE_ARMED' ORDER BY revision DESC LIMIT 1");
      requireThat(entry && JSON.parse(entry.detail).releaseGrant === release.grantPin &&
        JSON.parse(entry.detail).grantLifecycle === 1,'RELEASE_GRANT_SUPERSEDED');
    }
  }

  function checkAuthority(packet,now,firstArmAllowed = false) {
    const release = checkRelease(purposeFor(packet.scope.mode));
    if (release) requireThat(packet.cutover?.acceptance?.architectureReview === release.architecture &&
      packet.cutover?.acceptance?.ownerAcceptance === release.owner,'RELEASE_ACCEPTANCE_MISMATCH');
    if (releaseWorkflow) checkContinuity(packet,firstArmAllowed);
    const prior = releaseWorkflow && get("SELECT id FROM operation WHERE mode='bootstrap'");
    if (prior && packet.scope.mode !== 'bootstrap') {
      const target=JSON.parse(operation(prior.id).scope);
      const rows=db.prepare('SELECT body FROM source_artifact WHERE operation=? ORDER BY ordinal').all(prior.id).map(r=>JSON.parse(r.body));
      const s=packet.scope;
      requireThat(rows.length===3 && ['eventId','start','espnAthleteId','playerTeam','family','period','bookmaker','line','side'].every(k=>s[k]===target[k]) &&
        canonical(s.espnTeams)===canonical(target.espnTeams) && canonical(s.participants)===canonical(rows[0].candidate.participants) &&
        s.fixtureId===rows[0].candidate.fixtureId && s.marketId===rows[1].candidate && s.providerPlayerId===rows[2].candidate.providerPlayerId &&
        packet.playerSources?.catalogue?.digest===rows[1].digest && packet.playerSources?.odds?.digest===rows[2].digest,
      'BOOTSTRAP_REVIEW_LINK_MISMATCH');
    }
    if (!synthetic || packet.scope.mode === 'bootstrap' || prior || options.authority) {
      const authority = verifyAuthority(options.authority,packet,synthetic,meta().id,now);
      // Reviewed local debits already occupy durable slots. External carry-in is added separately.
      const daily = get('SELECT reserved,conservative FROM daily WHERE day=?', asDay(now));
      const localReservations = daily ? daily.reserved - daily.conservative : 0;
      const localDebits = packet.cutover.quota.usage.localDebitsBeforeBaseline;
      requireThat(Number.isSafeInteger(localDebits) && localDebits >= 0 && localDebits <= localReservations,
        'LOCAL_QUOTA_RECONCILIATION_MISMATCH');
      return authority;
    }
  }

  function armRelease(confirmed, packet, purpose) {
    requireThat(releaseWorkflow && ['OBSERVATION','SOURCE_ACQUISITION','BOOTSTRAP'].includes(purpose) &&
      confirmed === 'ARM ' + purpose + ' ' + packet?.approval?.scopeDigest, 'OWNER_CONFIRMATION_REQUIRED');
    const copied = structuredClone(packet);
    return mutate('RELEASE_ARMED', (m, now) => {
      const release = checkRelease(purpose);
      const source = purpose !== 'OBSERVATION';
      if (purpose === 'BOOTSTRAP') requireThat(get("SELECT sql FROM sqlite_schema WHERE type='table' AND name='operation'").sql.includes("'bootstrap'"),'BOOTSTRAP_SCHEMA_UNAVAILABLE');
      requireThat((purpose === 'BOOTSTRAP') === (copied.scope.mode === 'bootstrap'),'BOOTSTRAP_PURPOSE_REQUIRED');
      const approved = (source ? verifyAcquisition : verifyOperationalIntake)(copied,synthetic,now,checkAuthority(copied,now,true));
      const continuity = checkContinuity(copied,true);
      const workflow = get('SELECT * FROM workflow WHERE id=1');
      requireThat(m.mode === 'DISABLED' && !m.quarantine && !currentActive() &&
        approved.approval.installationId === m.id && workflow.purpose === null &&
        !workflow.observation_used && (!source || !workflow.source_used) &&
        !get('SELECT id FROM operation WHERE approval=?', approved.approval.id),
      'RELEASE_ARM_DENIED');
      const audit = refreshAllowance({synthetic, account:synthetic ? 'synthetic-free' : 'genuine-free',
        period:period(now),asOf:now,
        expires:synthetic ? allowanceExpiry(now) : Math.min(approved.limits.expiresAt,allowanceExpiry(now)),
        remaining:approved.limits.remaining}, now);
      run('UPDATE workflow SET purpose=?,approval=?,scope=?,limits=?,installation=?,generation=?,expiry=? WHERE id=1',
        purpose,approved.approval.id,canonical(approved.scope),canonical(approved.limits),m.id,
        m.generation+1,approved.limits.expiresAt);
      run("UPDATE installation SET mode='ENABLED', generation=generation+1");
      return {audit:{...audit,continuity,...(release?{releaseGrant:release.grantPin,grantLifecycle:1}:{}),purpose,approval:approved.approval.id,attestation:approved.limits.evidenceDigest},
        value:{purpose,approval:approved.approval.id}};
    });
  }

  function armGenuine(confirmed, packet, purpose = 'OBSERVATION') {
    requireThat(!synthetic, 'GENUINE_STATE_REQUIRED');
    return armRelease(confirmed,packet,purpose);
  }

  function armReleaseRehearsal(confirmed, packet, purpose) {
    requireThat(synthetic && releaseWorkflow, 'RELEASE_REHEARSAL_STATE_REQUIRED');
    return armRelease(confirmed,packet,purpose);
  }

  function updateAllowance(confirmed, snapshot) {
    requireThat(!releaseWorkflow && synthetic && confirmed === 'REFRESH SYNTHETIC', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('ALLOWANCE_REFRESHED', (m, now) => {
      requireThat(m.mode === 'ENABLED' && !m.quarantine && !currentActive(), 'ALLOWANCE_UPDATE_DENIED');
      const audit = refreshAllowance(snapshot(now), now);
      return {audit, value: audit};
    });
  }

  function reserve(approval, intent, confirmed, limits = null, packet = null) {
    requireThat(confirmed === (synthetic ? 'RUN SYNTHETIC' : 'RUN APPROVED GENUINE TRIAL') && uuid.test(approval) && intent?.synthetic === synthetic &&
      (Object.hasOwn(PLANS, intent.mode) || (releaseWorkflow && isAcquisition(intent.mode))), 'INVALID_APPROVAL');
    if (isAcquisition(intent.mode)) validateAcquisitionScope(intent,synthetic);
    else validateIntent(intent, synthetic);
    const reservedPacket = releaseWorkflow ? structuredClone(packet) : null;
    const operationId = mutate('RESERVED', (m, now) => {
      requireThat(m.mode === 'ENABLED' && !m.quarantine, 'COLLECTOR_DISABLED_OR_SEALED');
      requireThat(!get('SELECT id FROM operation WHERE approval=?', approval), 'DUPLICATE_APPROVAL');
      requireThat(!currentActive(), 'OPERATION_ACTIVE');
      const d = asDay(now);
      const end = Date.parse(d + 'T00:00:00.000Z') + DAY;
      const plan = planFor(intent.mode);
      if (releaseWorkflow) {
        checkArmedRelease(purposeFor(intent.mode));
        requireThat(reservedPacket && reservedPacket.approval.id === approval && canonical(reservedPacket.scope) === canonical(intent),'ARM_AUTHORIZATION_MISMATCH');
        const verify = isAcquisition(intent.mode) ? verifyAcquisition : verifyOperationalIntake;
        const checked = verify(reservedPacket,synthetic,now,checkAuthority(reservedPacket,now));
        requireThat(canonical(checked.limits) === canonical(limits),'ARM_AUTHORIZATION_MISMATCH');
        const armed = get('SELECT * FROM workflow WHERE id=1');
        requireThat(armed.purpose === (intent.mode === 'bootstrap' ? 'BOOTSTRAP' : isAcquisition(intent.mode) ? 'SOURCE_ACQUISITION' : 'OBSERVATION') &&
          armed.approval === approval && armed.installation === m.id && armed.generation === m.generation &&
          armed.operation === null && now < armed.expiry && limits &&
          armed.scope === canonical(intent) && armed.limits === canonical(limits), 'ARM_AUTHORIZATION_MISMATCH');
      }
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
      if (releaseWorkflow) {
        const field = isAcquisition(intent.mode) ? 'source_used' : 'observation_used';
        requireThat(run('UPDATE workflow SET '+field+'=1,operation=? WHERE id=1 AND '+field+'=0',id).changes===1,
          'RELEASE_OPERATION_ALREADY_USED');
      }
      for (const [ordinal, profile] of plan.entries()) {
        run("INSERT INTO permit VALUES (?,?,?,?,'ISSUED',NULL)", randomUUID(), id, ordinal, profile);
      }
      return {audit: {id, slots, utcDay: d, scopeDigest: sha(scope), ...(limits ? {attestation: limits.evidenceDigest} : {})}, value: id};
    });
    executorPacket = reservedPacket;
    return operationId;
  }

  function assertExecutor(id, m, now, verifyGrant = true) {
    const op = operation(id);
    requireThat(op && active.includes(op.status) && op.owner === nonce &&
      m.mode === 'ENABLED' && m.generation === op.generation &&
      op.day === asDay(now) && now < op.expiry, 'EXECUTION_FENCED');
    if (releaseWorkflow) {
      requireThat(get('SELECT operation FROM workflow WHERE id=1').operation === id, 'EXECUTION_FENCED');
      if (verifyGrant) checkArmedRelease(purposeFor(op.mode));
    }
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
        planFor(op.mode)[ordinal] === profile && slot.status === 'ISSUED' &&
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
      if (releaseWorkflow) {
        requireThat(executorPacket?.approval.id === op.approval, 'EXECUTION_FENCED');
        checkAuthority(executorPacket,now);
      }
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
        return grantRead(() => {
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
        const budgetMs = grantRead(() => {
          stateMatch();
          const m = meta();
          return checkScope(profile, fixtureStart, m, tick(m.wall));
        });
        dispatched = once;
        dispatchClaimed = false;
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
    requireThat(!releaseWorkflow, 'RELEASE_EXECUTOR_REQUIRED');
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
      requireThat(!isAcquisition(op.mode), 'SOURCE_CONFIRMATION_REQUIRED');
      const final = ordinal === planFor(op.mode).length - 1;
      requireThat(final === Boolean(observation), 'EVIDENCE_SEQUENCE_MISMATCH');
      run("UPDATE permit SET status='CONFIRMED', outcome=? WHERE id=?", sourceDigest, slot.id);
      if (final) {
        requireThat(observation.synthetic === synthetic && canonical(observation.scope) === op.scope && observation.sources.odds === sourceDigest,
          'EVIDENCE_SCOPE_MISMATCH');
        const body = canonical(observation);
        run('INSERT INTO observation VALUES (?,?,?)', id, body, sha(body));
        run("UPDATE operation SET status='COMPLETE' WHERE id=?", id);
        finishRelease(op,'COMPLETE');
      }
      return {audit: {id, ordinal, sourceDigest, final}, value: final};
    });
    dispatched = null;
    return result;
  }

  function finishRelease(op, status) {
    if (!releaseWorkflow) return;
    const acquisitionSucceeded = isAcquisition(op.mode) && status === 'COMPLETE';
    // A successful preliminary capture makes a new arm possible. Every
    // observation terminal result or unsuccessful capture seals permanently.
    run('UPDATE installation SET mode=?,generation=generation+1',
      acquisitionSucceeded ? 'DISABLED' : 'SEALED');
    run('UPDATE workflow SET purpose=NULL,approval=NULL,scope=NULL,limits=NULL,installation=NULL,generation=NULL,expiry=NULL,operation=NULL WHERE id=1');
  }

  function confirmSource(id, ordinal, record) {
    requireThat(releaseWorkflow, 'SOURCE_CONFIRMATION_REQUIRED');
    const confirmed = mutate('UNREVIEWED_SOURCE_SAVED', (m, now) => {
      const op = assertExecutor(id,m,now);
      const slot = permit(id,ordinal);
      requireThat(isAcquisition(op.mode) && slot?.status === 'BURNED' &&
        dispatched?.id === id && dispatched.ordinal === ordinal && dispatched.permit === slot.id &&
        record?.capturedAt <= now, 'NO_DISPATCH_TO_CONFIRM');
      validateSourceRecord(record,JSON.parse(op.scope),slot.profile,record.digest,op.expiry);
      run('INSERT INTO source_artifact VALUES (?,?,?)',id,ordinal,canonical(record));
      run("UPDATE permit SET status='CONFIRMED',outcome=? WHERE id=?",record.digest,slot.id);
      const final = ordinal === planFor(op.mode).length - 1;
      if (final) {
        run("UPDATE operation SET status='COMPLETE' WHERE id=?",id);
        finishRelease(op,'COMPLETE');
      }
      return {audit:{id,ordinal,sourceDigest:record.digest,final},value:final};
    });
    dispatched = null;
    return confirmed;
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
    finishRelease(op,outcome);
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

  function sealState(operationId) {
    const emergency = operationId !== undefined;
    const result = mutate(emergency ? 'EMERGENCY_SEALED' : 'SEALED', (m, now) => {
      const op = currentActive();
      if (emergency) requireThat(op?.id === operationId && op.owner === nonce,'EXECUTION_FENCED');
      else checkRelease('MAINTENANCE');
      run("UPDATE installation SET mode='SEALED', generation=generation+1");
      const audit = {at: now, active: op?.id ?? null};
      return {audit, value: audit};
    });
    grant = null;
    detached = null;
    return result;
  }

  function seal(confirmed) {
    requireThat(confirmed === (synthetic ? 'SEAL SYNTHETIC' : 'SEAL GENUINE'), 'OWNER_CONFIRMATION_REQUIRED');
    return sealState();
  }

  function revokeRelease(confirmed) {
    requireThat(confirmed === 'REVOKE RELEASE GRANT' && grantScoped,'OWNER_CONFIRMATION_REQUIRED');
    return mutate('RELEASE_GRANT_REVOKED', () => {
      const release = checkRelease('MAINTENANCE');
      const retired = {id:release.grant,pin:release.grantPin};
      return {audit:{active:null,retired},value:{revoked:retired.id}};
    });
  }

  function recover(confirmed) {
    requireThat(confirmed === 'RECOVER AND SEAL', 'OWNER_CONFIRMATION_REQUIRED');
    return mutate('RECOVERY_SEALED', (m, now, interrupted) => {
      checkRelease('MAINTENANCE');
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
        snapshotAsOf: p?.as_of ?? null,
        ...(releaseWorkflow ? {armedPurpose:rows.workflow[0].purpose, sourceUsed:!!rows.workflow[0].source_used,
          observationUsed:!!rows.workflow[0].observation_used} : {}), snapshotExpires: p?.expires ?? null,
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
          assertExecutor(id, m, tick(m.wall),false);
        });
      } catch { notify(); }
    });
    watcher.on('error', notify);
    return () => watcher.close();
  }

  const handle = {classification: synthetic ? 'SYNTHETIC' : 'GENUINE', releaseWorkflow,
    watchesRelease:grantScoped,
    checkAuthority:(packet,now,firstArmAllowed)=>grantRead(()=>checkAuthority(packet,now,firstArmAllowed)),
    watchFence, activate, armGenuine, armReleaseRehearsal, confirmSource, burn, close: () => db.close(), confirm, dispatchMock, fail, read,
    prepareDetached, recover, reserve, seal, emergencySeal:sealState, revokeRelease, updateAllowance};
  if (!synthetic) genuineHandles.set(handle,(capability,stage,profile,fixtureStart)=>grantRead(()=>{
    requireThat(capability === options.capability,'GENUINE_DISPATCH_RELEASE_BLOCKED');
    stateMatch();
    const m = meta();
    const now = tick(m.wall);
    if (stage === 'session') {
      requireThat(scopedRelease,'GENUINE_DISPATCH_RELEASE_BLOCKED');
      return;
    }
    const activePermit = stage === 'credential' ? detached : dispatched;
    requireThat(activePermit && (stage === 'credential' || stage === 'dispatch' && !dispatchClaimed),
      'EXECUTION_FENCED');
    const op = assertExecutor(activePermit.id,m,now);
    checkAuthority(executorPacket,now);
    const slot = permit(op.id,activePermit.ordinal);
    requireThat(slot?.id === activePermit.permit && slot.status === 'BURNED' &&
      (stage === 'credential' ? activePermit.profile !== 'scoreboard' :
        activePermit.profile === profile && JSON.parse(op.scope).start === fixtureStart),'EXECUTION_FENCED');
    if (stage === 'dispatch') dispatchClaimed = true;
  }));
  return handle;
}

function syntheticSnapshot(now, remaining = 250) {
  return {synthetic: true, account: 'synthetic-free', period: period(now), asOf: now,
    expires: allowanceExpiry(now), remaining};
}

function openState(location, options = {}) {
  return openInstallation(location, options, true);
}

function openGenuineState(location, options = {}) {
  const release = requireOperationalRelease(options.capability);
  requireThat(path.basename(path.resolve(location)) === genuineDirectory, 'GENUINE_STATE_DIRECTORY_REQUIRED');
  return openInstallation(location,{...options,expectedInstallation:release.installation},false,true);
}

function initializeReleaseRehearsal(location, now = Date.now()) {
  return initializeState(location, now, false, true, true);
}

function openReleaseRehearsal(location, options = {}) {
  return openInstallation(location, options, true, true);
}

function claimGenuineBoundary(state,capability,stage,profile,fixtureStart) {
  const claim = genuineHandles.get(state);
  requireThat(claim,'GENUINE_DISPATCH_RELEASE_BLOCKED');
  claim(capability,stage,profile,fixtureStart);
}

module.exports = {claimGenuineBoundary,asDay, initialize, initializeGenuine, initializeReleaseRehearsal,
  openState, openGenuineState, openReleaseRehearsal, syntheticSnapshot};
