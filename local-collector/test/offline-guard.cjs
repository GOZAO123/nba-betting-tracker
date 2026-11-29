'use strict';

const cp = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const Module = require('node:module');
const originalSpawn = cp.spawn;
const originalSpawnSync = cp.spawnSync;
const resolver = require('node:dns');
const guardPath = __filename;
const workerPath = path.join(__dirname, 'worker.cjs');
const helperPath = path.join(__dirname, 'dpapi-fake-only.ps1');
const systemRoot = process.env.SystemRoot || 'C:\\Windows';
const shell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
let attempts = 0;

function deny() {
  attempts++;
  throw new Error('OFFLINE_TRIPWIRE');
}
function block(object, names) {
  for (const name of names) {
    if (typeof object[name] === 'function') object[name] = deny;
  }
}
block(globalThis, ['fetch', 'WebSocket', 'EventSource']);
block(require('node:http'), ['request', 'get', 'createServer']);
block(require('node:https'), ['request', 'get', 'createServer']);
block(require('node:http2'), ['connect', 'createServer', 'createSecureServer']);
const sockets = require('node:net');
block(sockets, ['connect', 'createConnection', 'createServer']);
block(sockets.Socket.prototype, ['connect']);
block(sockets.Server.prototype, ['listen']);
const tls = require('node:tls');
block(tls, ['connect', 'createServer']);
const udp = require('node:dgram');
block(udp, ['createSocket']);
for (const target of [resolver, resolver.promises, resolver.Resolver.prototype, resolver.promises.Resolver.prototype]) {
  block(target, [...new Set([...Object.getOwnPropertyNames(target),
    ...Object.getOwnPropertyNames(Object.getPrototypeOf(target) ?? {})])]
    .filter(key => /^(lookup|resolve|reverse)/.test(key)));
}
block(cp, ['exec', 'execSync', 'execFile', 'execFileSync', 'spawn', 'spawnSync', 'fork']);
block(process, ['dlopen', 'getBuiltinModule']);
block(require('node:worker_threads'), ['Worker']);
block(require('node:cluster'), ['fork']);
const originalLoad = Module._load;
Module._load = function(request, ...args) {
  if (/^(?:undici|axios|got|node-fetch|firebase|google-auth-library|gaxios|@google-cloud|@firebase|proxy-agent|https-proxy-agent)(?:[-/]|$)/i.test(request)) {
    return deny();
  }
  return originalLoad.call(this, request, ...args);
};
Module.syncBuiltinESMExports();

function childEnv(includeTemp = true) {
  const out = {SystemRoot: systemRoot, WINDIR: systemRoot};
  if (includeTemp) Object.assign(out, {TEMP: require('node:os').tmpdir(), TMP: require('node:os').tmpdir()});
  return out;
}

function startWorker() {
  return originalSpawn(process.execPath, ['--no-warnings', '--require', guardPath, workerPath],
    {shell: false, windowsHide: true, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe']});
}

function startFakeDpapi(action) {
  if (process.platform !== 'win32' || !['Protect', 'Unprotect'].includes(action) ||
      !path.isAbsolute(shell) || !fs.statSync(shell).isFile() || !fs.statSync(helperPath).isFile()) {
    throw new Error('SYNTHETIC_DPAPI_NOT_AVAILABLE');
  }
  return originalSpawn(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', helperPath, action],
    {shell: false, windowsHide: true, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe']});
}

// Even deliberately swallowed guard errors make an offline process fail.
process.on('exit', () => {
  if (attempts) process.exitCode = 77;
});
function checkSyntheticAcl(verb, location) {
  const {aclInvocation} = require('../windows-acl.cjs');
  const [exe, args, options] = aclInvocation(verb, location);
  if (path.normalize(exe).toLowerCase() !== path.normalize(shell).toLowerCase()) return deny();
  return originalSpawnSync(exe, args, options);
}

function enableInteractiveAcl(parent) {
  const {isDeepStrictEqual} = require('node:util');
  const folder = path.join(parent, 'NBA-52D71-synthetic-only');
  cp.spawnSync = (exe, args, options) => {
    const {aclInvocation} = require('../windows-acl.cjs');
    if (path.normalize(exe).toLowerCase() !== path.normalize(shell).toLowerCase()) return deny();
    for (const verb of ['Create','Verify']) {
      const [expectedExe, expectedArgs, expectedOptions] = aclInvocation(verb, folder);
      if (exe === expectedExe && isDeepStrictEqual(args, expectedArgs) &&
          isDeepStrictEqual(options, expectedOptions)) {
        return originalSpawnSync(exe, args, options);
      }
    }
    return deny();
  };
  Module.syncBuiltinESMExports();
}

function releaseProbe(operational) {
  const entry = path.join(__dirname, '..', operational ? 'operational-cli.cjs' : 'cli.cjs');
  return originalSpawnSync(process.execPath, ['--no-warnings', '--require', guardPath, entry,
    '--live', '--profile=https://invalid.invalid', '--now', '--release=true'],
  {encoding:'utf8', timeout:5000, maxBuffer:4096, shell:false, windowsHide:true,
    env:{...childEnv(), ODDSPAPI_ENABLED:'true', LIVE_ENABLE:'1'}});
}

function releaseWorkflowProbe(verb) {
  if (!['init','status','validate','arm','run','seal','recover','export'].includes(verb)) return deny();
  return originalSpawnSync(process.execPath,['--no-warnings','--require',guardPath,
    path.join(__dirname,'..','operational-cli.cjs'),verb,'source','X:/not-examined.json'],
  {encoding:'utf8',timeout:5000,maxBuffer:4096,shell:false,windowsHide:true,
    env:{...childEnv(), ODDSPAPI_ENABLED:'true', LIVE_ENABLE:'1'}});
}
module.exports = {checkSyntheticAcl, count: () => attempts, enableInteractiveAcl, releaseProbe, releaseWorkflowProbe, startFakeDpapi, startWorker};
