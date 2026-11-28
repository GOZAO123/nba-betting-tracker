'use strict';

const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const BASE = 'adb77e627313565e7bb7ff51aaf8ad7004fb9ac5';
const SOURCE_DIRECTORY = 'functions/first-collection';
const ROLES = {
  collector: {entrypoint: 'collector-entrypoint.cjs', handler: 'disabledCollector'},
  broker: {entrypoint: 'provider-broker-entrypoint.cjs', handler: 'disabledProviderBroker'},
};
const SOURCE_FILES = [
  '.gitattributes', 'assemble.cjs', 'disabled-package.test.cjs', 'package-manifest.json',
  ...Object.values(ROLES).map(role => role.entrypoint),
].sort();
const EXCLUSIONS = [
  'All files except the role entrypoint, including the other role entrypoint',
  'Build and review files, tests, fixtures, and emulator code',
  'Environment files, credentials, Firebase configuration, and SDKs',
  'Legacy application, authority, and provider transport implementations',
];

// Check each component so a normal-looking leaf below a junction also fails.
function assertPlainPath(location, kind) {
  const inspect = kind === 'file' ? 'isFile' : 'isDirectory';
  const stat = fs.lstatSync(location);
  if (stat.isSymbolicLink() || !stat[inspect]()) {
    throw new Error('Expected a plain ' + kind + ': ' + location);
  }
  if (kind === 'file' && stat.nlink !== 1) {
    throw new Error('Hard-linked sources are forbidden: ' + location);
  }

  let parent = path.dirname(location);
  while (parent !== location) {
    const stat = fs.lstatSync(parent);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('Expected a plain directory: ' + parent);
    }
    location = parent;
    parent = path.dirname(parent);
  }
}

function readSources(source) {
  assertPlainPath(source, 'directory');
  const names = fs.readdirSync(source).sort();
  if (JSON.stringify(names) !== JSON.stringify(SOURCE_FILES)) {
    throw new Error('Unexpected source contents');
  }
  for (const name of names) {
    assertPlainPath(path.join(source, name), 'file');
  }

  const policy = JSON.parse(fs.readFileSync(path.join(source, 'package-manifest.json'), 'utf8'));
  if (policy.schema !== 1 || policy.sourceCommit !== BASE || policy.node !== '22.x' ||
      policy.disabled !== true ||
      JSON.stringify(Object.keys(policy.roles ?? {}).sort()) !== JSON.stringify(Object.keys(ROLES).sort())) {
    throw new Error('Unexpected package policy');
  }

  return Object.entries(ROLES).map(([role, {entrypoint, handler}]) => {
    const rule = policy.roles[role];
    if (rule?.source !== SOURCE_DIRECTORY + '/' + entrypoint || rule.destination !== entrypoint) {
      throw new Error('Unexpected source or destination for ' + role);
    }
    const sourceBytes = fs.readFileSync(path.join(source, entrypoint));
    const sha256 = createHash('sha256').update(sourceBytes).digest('hex');
    if (sha256 !== rule.sha256) {
      throw new Error('Source fingerprint mismatch for ' + role);
    }

    // Recognize only the reviewed denial program. A new hash cannot authorize imports,
    // dynamic loading, input access, or code outside this literal handler.
    const literal = Buffer.from(
      "'use strict';\n\nmodule.exports = function " + handler + "() {\n" +
      "  return {status: 'DENIED', code: 'DISABLED'};\n};\n",
    );
    if (!sourceBytes.equals(literal)) {
      throw new Error('Entrypoint exceeds the literal denial program for ' + role);
    }

    return {
      sourceBytes,
      manifest: {
        schema: 1,
        role,
        sourceCommit: BASE,
        sourceState: 'uncommitted Step 52D.66 patch against sourceCommit',
        entrypoint,
        node: policy.node,
        disabled: true,
        dependencyClosure: {local: [], builtin: [], packages: []},
        packageJson: null,
        lockfile: null,
        files: [{source: rule.source, destination: entrypoint, sha256}],
        excluded: EXCLUSIONS,
      },
    };
  });
}

function assemble(sourceDirectory, outputDirectory) {
  if (process.versions.node.split('.')[0] !== '22') {
    throw new Error('Node.js 22 is required');
  }
  if (outputDirectory.split(/[\\/]/).some(part => part === '..')) {
    throw new Error('Output path traversal is forbidden');
  }
  const source = path.resolve(sourceDirectory);
  const output = path.resolve(outputDirectory);
  const repository = path.resolve(source, '..', '..');
  assertPlainPath(path.dirname(output), 'directory');

  const repositoryReal = fs.realpathSync.native(repository);
  const outputReal = path.join(fs.realpathSync.native(path.dirname(output)), path.basename(output));
  const relative = path.relative(repositoryReal, outputReal);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep))) {
    throw new Error('Output must be outside the source repository');
  }

  const bundles = readSources(source);
  fs.mkdirSync(output);
  for (const {sourceBytes, manifest} of bundles) {
    const bundle = path.join(output, manifest.role);
    fs.mkdirSync(bundle);
    fs.writeFileSync(path.join(bundle, manifest.entrypoint), sourceBytes, {flag: 'wx'});
    fs.writeFileSync(path.join(output, manifest.role + '-manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n', {flag: 'wx'});
  }
}

if (require.main === module) {
  if (process.argv.length !== 3) {
    throw new Error('Usage: node assemble.cjs <new-outside-repository-directory>');
  }
  assemble(__dirname, process.argv[2]);
}

module.exports = {assemble};
