'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {exact, parse, plainPath, readBounded, requireThat, sha} = require('./format.cjs');

const entrypoint = 'operational-cli.cjs';
const runtime = {node:'22.23.4',platform:'win32',arch:'x64'};
const limit = 4 << 20;

function runtimeFiles(root) {
  // A release package has only the reviewed runtime tree. Tests ship separately.
  const collect = (directory, prefix = '') => fs.readdirSync(directory,{withFileTypes:true}).flatMap(entry => {
    const relative = prefix + entry.name;
    requireThat(/^[a-z0-9.-]+$/i.test(entry.name),'RELEASE_FILE_UNEXPECTED');
    const file = path.join(directory,entry.name);
    if (entry.isDirectory() && relative === 'reviewed') return collect(plainPath(file,true),'reviewed/');
    requireThat(entry.isFile(),'RELEASE_FILE_UNEXPECTED');
    return [relative];
  });
  return collect(plainPath(root,true)).sort();
}

function verifyMeasuredRelease(root, executable, manifestBytes, approvedPin) {
  // The launcher receives the approved pin out of band, never from operation intake.
  requireThat(typeof approvedPin === 'string' && /^[a-f0-9]{64}$/.test(approvedPin) &&
    sha(manifestBytes) === approvedPin,'RELEASE_MEASUREMENT_UNAPPROVED');
  const m = parse(manifestBytes,65536).data;
  requireThat(exact(m,['version','release','entrypoint','runtime','executable','files','policy']) &&
    m.version === 1 && /^[a-f0-9]{40}$/.test(m.release) && m.entrypoint === entrypoint &&
    exact(m.runtime,Object.keys(runtime)) && Object.entries(runtime).every(([k,v])=>m.runtime[k]===v) &&
    m.policy === 'PERSISTENT_CREDENTIAL_ISOLATION_V1' && process.platform === runtime.platform &&
    process.arch === runtime.arch && process.versions.node === runtime.node,'RELEASE_MEASUREMENT_INVALID');
  const names = runtimeFiles(root);
  requireThat(names.includes(entrypoint) && names.includes('source-reuse.json') && exact(m.files,names),
    'RELEASE_INVENTORY_MISMATCH');
  for (const name of names) {
    requireThat(sha(readBounded(path.join(root,name),limit)) === m.files[name],'RELEASE_SOURCE_MISMATCH');
  }
  const deps = parse(readBounded(path.join(root,'source-reuse.json'),limit),limit).data.staticDependencies;
  requireThat(Object.entries(deps).filter(([name])=>!name.startsWith('test/')).every(([name,item])=>
    Object.hasOwn(m.files,name) && m.files[name]===item.sha256),'RELEASE_DEPENDENCY_MISMATCH');
  requireThat(sha(readBounded(executable,128 << 20)) === m.executable,'RELEASE_EXECUTABLE_MISMATCH');
  return Object.freeze({release:m.release,entrypoint:path.join(root,entrypoint),policy:m.policy,pin:approvedPin});
}

module.exports = {verifyMeasuredRelease,runtimeFiles};
