'use strict';

// Bootstrap dependencies are Node built-ins. The operator verifies these launcher
// bytes and the actual Node executable out of band before launching.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const {isBuiltin} = require('node:module');

const custodyPins = Object.freeze({
  'format.cjs':'8eb89df63f52a87477ab653ddebb3369befef2a92133dda7c9d943f390867ab8',
  'windows-acl.cjs':'9ee901871f0bcf7b1cc3736034e1d55ec76d0e6a81884ebd4c9a4e3c9c587184'
});
const policy = 'PERSISTENT_CREDENTIAL_ISOLATION_V1';
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const kinds = ['INIT','MAINTENANCE','OBSERVATION','BOOTSTRAP','SOURCE_ACQUISITION'];
function need(ok,code='GENUINE_DISPATCH_RELEASE_BLOCKED') {
  if (!ok) throw Object.assign(Error(code),{code});
}
function fields(o,list) {
  return o && typeof o === 'object' && !Array.isArray(o) &&
    Object.keys(o).length === list.length && list.every(k=>Object.hasOwn(o,k));
}
function read(file,limit) {
  const full = path.resolve(file);
  let item = full;
  while (true) {
    const info = fs.lstatSync(item);
    need(!info.isSymbolicLink() && (item === full ? info.isFile() && info.nlink === 1 : info.isDirectory()));
    const parent = path.dirname(item);
    if (parent === item) break;
    item = parent;
  }
  const fd = fs.openSync(full,'r');
  try {
    const size = fs.fstatSync(fd).size;
    need(size > 0 && size <= limit);
    const bytes = Buffer.alloc(size+1);
    let offset = 0;
    while (offset < bytes.length) {
      const n = fs.readSync(fd,bytes,offset,bytes.length-offset);
      if (!n) break;
      offset += n;
    }
    need(offset === size);
    return bytes.subarray(0,size);
  } finally { fs.closeSync(fd); }
}

function verifiedGrant(rootBytes,bytes,signature,namespace,now) {
  const key = crypto.createPublicKey(rootBytes);
  need(key.asymmetricKeyType === 'ed25519' && signature.length === 64 &&
    crypto.verify(null,bytes,key,signature),'RELEASE_GRANT_SIGNATURE_INVALID');
  const grant = JSON.parse(bytes);
  need(fields(grant,['version','namespace','id','measurement','launcher','installation','policy','purposes',
    'issuedAt','expiresAt','review','architecture','owner']) && grant.version === 1 && grant.namespace === namespace &&
    uuid.test(grant.id) && uuid.test(grant.installation) && hex.test(grant.measurement) && hex.test(grant.launcher) &&
    grant.policy === policy && Array.isArray(grant.purposes) && grant.purposes.length > 0 &&
    new Set(grant.purposes).size === grant.purposes.length && grant.purposes.every(p=>kinds.includes(p)) &&
    Number.isSafeInteger(grant.issuedAt) && Number.isSafeInteger(grant.expiresAt) &&
    grant.issuedAt >= 0 && grant.issuedAt <= now && now < grant.expiresAt &&
    grant.expiresAt-grant.issuedAt <= 900000 && [grant.review,grant.architecture,grant.owner].every(x=>
      typeof x==='string' && /^[a-zA-Z0-9._:/-]{6,160}$/.test(x)) &&
    hex.test(grant.architecture) && hex.test(grant.owner) && grant.architecture !== grant.owner,'RELEASE_GRANT_INVALID');
  return grant;
}

function loader(root,bytes,context) {
  const cache = new Map();
  function load(name) {
    const file = path.join(root,name);
    need(bytes.has(name),'RELEASE_MODULE_UNAPPROVED');
    if (cache.has(name)) return cache.get(name).exports;
    const unit = {exports:{}};
    if (name === 'release-fence.cjs') unit.releaseContext = context;
    const source = new TextDecoder('utf-8',{fatal:true}).decode(bytes.get(name));
    const run = vm.compileFunction(source,['exports','require','module','__filename','__dirname'],{filename:file});
    cache.set(name,unit);
    run(unit.exports,request=>{
      if (typeof request === 'string' && request.startsWith('node:') && isBuiltin(request)) return require(request);
      need(typeof request === 'string' && /^\.\/[a-z0-9.\/-]+$/.test(request),'RELEASE_MODULE_UNAPPROVED');
      const relative = path.posix.normalize(path.posix.join(path.posix.dirname(name),request));
      const target = bytes.has(relative) ? relative : relative+'.js';
      return load(target);
    },unit,file,path.dirname(file));
    return unit.exports;
  }
  return load;
}

function measure(root,executable,manifestBytes,pin) {
  need(digest(manifestBytes) === pin,'RELEASE_MEASUREMENT_UNAPPROVED');
  const manifest = JSON.parse(manifestBytes);
  const bytes = new Map();
  for (const name of ['format.cjs','release-measurement.cjs']) {
    const file = read(path.join(root,name),4<<20);
    need(digest(file) === manifest.files?.[name],'RELEASE_SOURCE_MISMATCH');
    bytes.set(name,file);
  }
  const measurement = loader(root,bytes)('release-measurement.cjs')
    .verifyMeasuredRelease(root,executable,manifestBytes,pin);
  for (const name of Object.keys(manifest.files)) {
    need(/^(?:reviewed\/)?[a-z0-9.-]+$/i.test(name) && !['.','..'].includes(path.posix.basename(name)),'RELEASE_FILE_UNEXPECTED');
    const content = read(path.join(root,name),4<<20);
    need(digest(content) === manifest.files[name],'RELEASE_SOURCE_MISMATCH');
    bytes.set(name,content);
  }
  return {measurement,bytes};
}

function session({namespace,rootBytes,readActive,manifestBytes,root,executable,launcher,now}) {
  const active = readActive();
  const first = verifiedGrant(rootBytes,active.bytes,active.signature,namespace,now());
  need(digest(read(launcher,1<<20)) === first.launcher,'RELEASE_LAUNCHER_MISMATCH');
  const {measurement,bytes} = measure(root,executable,manifestBytes,first.measurement);
  const pin = digest(active.bytes);
  const capability = Object.freeze({});
  const context = (presented,installation,purpose) => {
    need(presented === capability);
    let current;
    try { current = readActive(); }
    catch (error) {
      if (error.code === 'RELEASE_GRANT_REVOKED') error.retiredGrant = {id:first.id,pin};
      throw error;
    }
    const grant = verifiedGrant(rootBytes,current.bytes,current.signature,namespace,now());
    if (digest(current.bytes) !== pin) {
      throw Object.assign(Error('RELEASE_GRANT_SUPERSEDED'),{
        code:'RELEASE_GRANT_SUPERSEDED',retiredGrant:{id:first.id,pin}});
    }
    need((installation === undefined || installation === grant.installation) &&
      (purpose === undefined || grant.purposes.includes(purpose)),'RELEASE_GRANT_SCOPE_MISMATCH');
    return Object.freeze({...measurement,installation:grant.installation,expiresAt:grant.expiresAt,grant:grant.id,grantPin:pin,purposes:Object.freeze(grant.purposes),architecture:grant.architecture,owner:grant.owner});
  };
  return {load:loader(root,bytes,namespace === 'GENUINE' ? context : undefined),check:(installation,purpose)=>
    context(capability,installation,purpose),capability,measurement};
}

function qualifySynthetic(config) {
  // Qualification cannot create a genuine module context.
  const {load,check,measurement} = session({...config,namespace:'SYNTHETIC',now:config.now});
  return {load,check,measurement};
}

async function launch() {
  need(require.main === module && process.platform === 'win32' && process.arch === 'x64' &&
    process.versions.node === '22.23.4' && process.execArgv.length === 0 &&
    (process.env.SystemRoot ?? '').toLowerCase() === 'c:\\windows' &&
    !require('node:inspector').url() && !Object.keys(process.env).some(k=>
      /^(?:NODE_|OPENSSL_|SSL_CERT_|(?:HTTP|HTTPS|ALL|NO)_PROXY$)/i.test(k)));
  const folder = path.join(process.env.LOCALAPPDATA ?? '', 'NBA-52D75G1-release-trust');
  need(path.isAbsolute(folder) && path.resolve(__filename).toLowerCase() === path.join(folder,'trusted-launcher.cjs').toLowerCase());
  const file = name=>path.join(folder,name);
  const runtime = file('runtime');
  // Verify custody with launcher-pinned code before trusting any local root or package.
  const custody = new Map();
  for (const [name,pin] of Object.entries(custodyPins)) {
    const content = read(path.join(runtime,name),4<<20);
    need(digest(content) === pin,'RELEASE_CUSTODY_CODE_MISMATCH');
    custody.set(name,content);
  }
  loader(runtime,custody)('windows-acl.cjs').privateFolder('VerifyTree',folder);
  const rootBytes = read(file('reviewer.pub'),4096);
  const readActive = () => {
    // A single atomically replaced envelope is the active grant.
    need(digest(read(file('reviewer.pub'),4096)) === digest(rootBytes),'RELEASE_ROOT_CHANGED');
    let active;
    try { active = JSON.parse(read(file('release-active.json'),8192)); }
    catch (error) {
      if (error.code === 'ENOENT') throw Object.assign(Error('RELEASE_GRANT_REVOKED'),{code:'RELEASE_GRANT_REVOKED'});
      throw error;
    }
    need(fields(active,['grant','signature']) && typeof active.grant==='string' && typeof active.signature==='string');
    return {bytes:Buffer.from(active.grant,'base64'),signature:Buffer.from(active.signature,'base64')};
  };
  const admitted = session({namespace:'GENUINE',rootBytes,readActive,manifestBytes:read(file('measurement.json'),65536),
    root:runtime,executable:process.execPath,launcher:__filename,now:Date.now});
  const {main} = admitted.load('operational-cli.cjs');
  return main(process.argv.slice(2),admitted.capability);
}

if (require.main === module) launch().then(code=>{process.exitCode=code;},error=>{
  const code = /^RELEASE_[A-Z_]+$/.test(error?.code) ? error.code : 'GENUINE_DISPATCH_RELEASE_BLOCKED';
  process.stdout.write(JSON.stringify({status:'DENIED',code})+'\n');
  process.exitCode=1;
});
module.exports = {qualifySynthetic};
