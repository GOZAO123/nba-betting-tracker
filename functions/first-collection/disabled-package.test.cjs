'use strict';

const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const {createHash} = require('node:crypto');
const dns = require('node:dns');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const http2 = require('node:http2');
const dgram = require('node:dgram');
const Module = require('node:module');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const {test} = require('node:test');
const {assemble} = require('./assemble.cjs');

const DENIED = {status: 'DENIED', code: 'DISABLED'};
const ENTRYPOINTS = {
  collector: 'collector-entrypoint.cjs',
  broker: 'provider-broker-entrypoint.cjs',
};

function wireTripwires(t, allowed) {
  const deny = kind => function unexpectedEffect() { throw new Error('tripwire: ' + kind); };
  const intercept = [
    [globalThis, ['fetch', 'WebSocket', 'setTimeout', 'setInterval', 'setImmediate'], 'global network or task'],
    [http, ['request', 'get'], 'HTTP'],
    [https, ['request', 'get'], 'HTTPS'],
    [http2, ['connect'], 'HTTP/2'],
    [net, ['connect', 'createConnection'], 'TCP'],
    [net.Socket.prototype, ['connect'], 'TCP socket'],
    [tls, ['connect'], 'TLS'],
    [dgram, ['createSocket'], 'UDP socket'],
    [childProcess, ['exec', 'execFile', 'execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork'], 'child process'],
    [process, ['getBuiltinModule', 'dlopen'], 'builtin or native loader'],
  ];
  for (const resolver of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    const methods = Object.getOwnPropertyNames(resolver).filter(name =>
      /^(lookup|resolve|reverse)/.test(name) && typeof resolver[name] === 'function');
    intercept.push([resolver, methods, 'DNS']);
  }
  for (const [target, methods, kind] of intercept) {
    for (const method of methods) t.mock.method(target, method, deny(kind));
  }
  const load = Module._load;
  t.mock.method(Module, '_load', function(request, parent, isMain) {
    if (!allowed.has(request)) {
      throw new Error('tripwire: module load ' + request);
    }
    return load.call(this, request, parent, isMain);
  });
}

function assertDisabled(t, filename) {
  const allowed = new Set([filename]);
  wireTripwires(t, allowed);
  delete require.cache[filename];
  const handler = require(filename);
  allowed.clear();
  const adversarial = new Proxy({}, {
    get() { assert.fail('Request property read'); },
    ownKeys() { assert.fail('Request keys read'); },
    getPrototypeOf() { assert.fail('Request prototype read'); },
  });
  const inputs = [
    undefined, null, false, 0, 'enable', [], {}, {auth: null},
    {enabled: true, auth: {token: 'synthetic'}, operation: 'dispatch'}, adversarial,
  ];
  for (const input of inputs) assert.deepEqual(handler(input, adversarial), DENIED);
  handler().status = 'modified';
  assert.deepEqual(handler(), DENIED);
  return Promise.all(Array.from({length: 40}, () => Promise.resolve().then(() => {
    assert.deepEqual(handler(adversarial), DENIED);
  })));
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nba-disabled-'));
  t.after(() => {
    assert.equal(fs.realpathSync(path.dirname(root)), fs.realpathSync(os.tmpdir()));
    assert.equal(fs.realpathSync(path.dirname(fs.realpathSync(root))), fs.realpathSync(os.tmpdir()));
    fs.rmSync(root, {recursive: true, force: true});
  });
  const source = path.join(root, 'repository', 'functions', 'first-collection');
  fs.cpSync(__dirname, source, {recursive: true});
  return {root, source, stage: path.join(root, 'stage')};
}

function readPolicy(source) {
  return JSON.parse(fs.readFileSync(path.join(source, 'package-manifest.json'), 'utf8'));
}

function writePolicy(source, policy) {
  fs.writeFileSync(path.join(source, 'package-manifest.json'), JSON.stringify(policy));
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('synthetic violations hit tripwires before I/O or SDK resolution', t => {
  wireTripwires(t, new Set());
  for (const [attempt, kind] of [
    [() => fetch(), 'global network'],
    [() => new WebSocket(), 'global network'],
    [() => setInterval(), 'global network'],
    [() => http.request(), 'HTTP'],
    [() => https.get(), 'HTTPS'],
    [() => http2.connect(), 'HTTP/2'],
    [() => new net.Socket().connect(), 'TCP socket'],
    [() => tls.connect(), 'TLS'],
    [() => dgram.createSocket(), 'UDP'],
    [() => dns.lookup(), 'DNS'],
    [() => dns.promises.resolve4(), 'DNS'],
    [() => new dns.Resolver().resolve(), 'DNS'],
    [() => childProcess.spawn(), 'child process'],
    [() => process.getBuiltinModule('node:net'), 'builtin or native loader'],
    ...['oddspapi', 'firebase-admin/app', 'firebase-admin/firestore', '@google-cloud/secret-manager',
      'google-auth-library', './offline-protected-quota', 'node:worker_threads'].map(id =>
      [() => require(id), 'module load ' + id]),
  ]) {
    assert.throws(attempt, {message: new RegExp('^tripwire: ' + kind)});
  }
});

for (const [role, entrypoint] of Object.entries(ENTRYPOINTS)) {
  test(role + ' cold import and repeated or concurrent calls always deny', async t => {
    const environment = [
      'ODDSPAPI_ONE_QUOTE_ENABLED', 'ODDSPAPI_PROVIDER_BROKER_ENABLED',
      'COLLECTOR_ENABLED', 'BROKER_ENABLED', 'ENABLE_COLLECTION', 'NODE_ENV',
    ];
    const before = environment.map(name => process.env[name]);
    for (const name of environment) process.env[name] = name === 'NODE_ENV' ? 'production' : 'true';
    try {
      await assertDisabled(t, path.join(__dirname, entrypoint));
    } finally {
      environment.forEach((name, i) => {
        if (before[i] === undefined) delete process.env[name];
        else process.env[name] = before[i];
      });
    }
  });

  test(role + ' staged handler cold imports and denies under the same tripwires', async t => {
    const {source, stage} = fixture(t);
    assemble(source, stage);
    await assertDisabled(t, path.join(stage, role, entrypoint));
  });
}

test('independent assemblies match bytes and keep role bundles minimal', t => {
  const {root, source, stage} = fixture(t);
  const second = path.join(root, 'second');
  assemble(source, stage);
  assemble(source, second);
  assert.deepEqual(fs.readdirSync(stage).sort(), [
    'broker', 'broker-manifest.json', 'collector', 'collector-manifest.json',
  ]);
  for (const [role, entrypoint] of Object.entries(ENTRYPOINTS)) {
    const manifestFile = role + '-manifest.json';
    const manifest = JSON.parse(fs.readFileSync(path.join(stage, manifestFile), 'utf8'));
    const stagedFile = path.join(role, entrypoint);
    assert.deepEqual(fs.readdirSync(path.join(stage, role)), [entrypoint]);
    assert.equal(manifest.role, role);
    assert.equal(manifest.entrypoint, entrypoint);
    assert.equal(manifest.node, '22.x');
    assert.equal(manifest.disabled, true);
    assert.deepEqual(manifest.dependencyClosure, {local: [], builtin: [], packages: []});
    assert.equal(manifest.packageJson, null);
    assert.equal(manifest.lockfile, null);
    assert.equal(manifest.files[0].sha256, sha256(path.join(stage, stagedFile)));
    for (const relative of [manifestFile, stagedFile]) {
      assert.deepEqual(fs.readFileSync(path.join(stage, relative)), fs.readFileSync(path.join(second, relative)));
    }
  }
  assert.throws(() => assemble(source, stage), {code: 'EEXIST'});
});

for (const name of ['.env.production', '.firebaserc', 'firebase.json', 'synthetic-key.json',
  'test-fixture.cjs', 'emulator', 'node_modules', 'unexpected.cjs']) {
  test('rejects extra source ' + name, t => {
    const {source, stage} = fixture(t);
    fs.writeFileSync(path.join(source, name), 'synthetic placeholder\n');
    assert.throws(() => assemble(source, stage), /Unexpected source contents/);
    assert.equal(fs.existsSync(stage), false);
  });
}

test('rejects manifest traversal in either path and staging inside the source repository', t => {
  const {root, source, stage} = fixture(t);
  for (const key of ['source', 'destination']) {
    const policy = readPolicy(source);
    policy.roles.collector[key] = '../collector-entrypoint.cjs';
    writePolicy(source, policy);
    assert.throws(() => assemble(source, stage), /Unexpected source or destination/);
    assert.equal(fs.existsSync(stage), false);
    policy.roles.collector[key] = key === 'source'
      ? 'functions/first-collection/collector-entrypoint.cjs' : 'collector-entrypoint.cjs';
    writePolicy(source, policy);
  }
  assert.throws(() => assemble(source, root + path.sep + '..' + path.sep + 'outside'), /path traversal/);
  assert.throws(() => assemble(source, path.join(root, 'repository', 'out')), /outside the source repository/);
});

test('rejects a modified entrypoint with the original hash', t => {
  const {source, stage} = fixture(t);
  fs.appendFileSync(path.join(source, ENTRYPOINTS.broker), '\n');
  assert.throws(() => assemble(source, stage), /Source fingerprint mismatch/);
  assert.equal(fs.existsSync(stage), false);
});

for (const [label, code] of [
  ['unresolved import', "require('./missing.cjs');"],
  ['dynamic import', "import('node:net');"],
  ['credential-shaped content', "const token = 'synthetic-token';"],
  ['enablement switch', 'if (process.env.ENABLE_COLLECTION) process.exit();'],
]) {
  test('rejects ' + label + ' even when the manifest digest is updated', t => {
    const {source, stage} = fixture(t);
    const entrypoint = path.join(source, ENTRYPOINTS.collector);
    fs.appendFileSync(entrypoint, code + '\n');
    const policy = readPolicy(source);
    policy.roles.collector.sha256 = sha256(entrypoint);
    writePolicy(source, policy);
    assert.throws(() => assemble(source, stage), /literal denial program/);
    assert.equal(fs.existsSync(stage), false);
  });
}

test('rejects an ancestor junction or symlink for either tree', t => {
  const {root, source, stage} = fixture(t);
  const link = path.join(root, 'linked');
  try {
    fs.symlinkSync(path.join(root, 'repository'), link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    t.skip('Local environment does not permit creating test junctions or symlinks');
    return;
  }
  assert.throws(() => assemble(path.join(link, 'functions', 'first-collection'), stage), /plain directory/);
  assert.throws(() => assemble(source, path.join(link, 'out')), /plain directory/);
  assert.equal(fs.existsSync(stage), false);
});

test('rejects a hard-linked entrypoint', t => {
  const {root, source, stage} = fixture(t);
  const entrypoint = path.join(source, ENTRYPOINTS.broker);
  fs.renameSync(entrypoint, path.join(root, 'linked.cjs'));
  fs.linkSync(path.join(root, 'linked.cjs'), entrypoint);
  assert.throws(() => assemble(source, stage), /Hard-linked sources/);
  assert.equal(fs.existsSync(stage), false);
});
