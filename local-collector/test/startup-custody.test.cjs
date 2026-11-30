'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {generateKeyPairSync} = require('node:crypto');
const {sha} = require('../format.cjs');
const {privateFolder} = require('../windows-acl.cjs');

test('Windows launcher checks every custody pin and reaches missing grant with reviewed bytes', {
  skip: process.platform !== 'win32'
}, t => {
  assert.equal(sha(fs.readFileSync(process.execPath)),
    'dccc52de28d8df2ee22d2062424f8c563070d95d8ad70c54c4bf01d590dec14f');
  const source = path.resolve(__dirname,'..');
  const launcher = fs.readFileSync(path.join(source,'trusted-launcher.cjs'));
  const pins = /const custodyPins = Object\.freeze\(\{([^}]+)\}\);/.exec(launcher.toString('utf8'))[1]
    .trim().split(/\s*,\s*/).map(entry => {
      const [,name,pin] = /^'([a-z.-]+)':'([a-f0-9]{64})'$/.exec(entry);
      return [name,pin];
    });
  assert.deepEqual(pins.map(([name])=>name).sort(),['format.cjs','windows-acl.cjs']);

  const profile = fs.mkdtempSync(path.join(os.tmpdir(),'nba75g3-startup-'));
  t.after(()=>{
    assert.equal(path.dirname(profile),path.resolve(os.tmpdir()));
    assert.match(path.basename(profile),/^nba75g3-startup-[a-zA-Z0-9]+$/);
    fs.rmSync(profile,{recursive:true});
  });
  const folder = path.join(profile,'NBA-52D75G1-release-trust');
  privateFolder('Create',folder);
  const runtime = path.join(folder,'runtime');
  fs.mkdirSync(runtime);
  const entry = path.join(folder,'trusted-launcher.cjs');
  fs.writeFileSync(entry,launcher);
  const {publicKey} = generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(folder,'reviewer.pub'),publicKey.export({type:'spki',format:'pem'}));
  // Startup reads this before checking for the grant, which must be absent.
  fs.writeFileSync(path.join(folder,'measurement.json'),'{}');

  const originals = pins.map(([name,pin])=>{
    const bytes = fs.readFileSync(path.join(source,name));
    assert.equal(sha(bytes),pin,name);
    const file = path.join(runtime,name);
    fs.writeFileSync(file,bytes);
    return {name,file,bytes};
  });

  // Run the unmodified CLI directly, with no provider modules or credential files in the profile.
  function expectDenial(code) {
    const result = spawnSync(process.execPath,[entry,'status'],{
      cwd:profile,env:{SystemRoot:process.env.SystemRoot,LOCALAPPDATA:profile,USERPROFILE:profile,
        TEMP:profile,TMP:profile},
      encoding:'utf8',timeout:15000,maxBuffer:4096,windowsHide:true
    });
    assert.ifError(result.error);
    assert.equal(result.status,1,result.stderr);
    assert.equal(result.stderr,'');
    assert.deepEqual(JSON.parse(result.stdout),{status:'DENIED',code});
  }

  expectDenial('RELEASE_GRANT_REVOKED');
  for (const {name,file,bytes} of originals) {
    fs.appendFileSync(file,'\n// altered custody bytes\n');
    expectDenial('RELEASE_CUSTODY_CODE_MISMATCH');
    t.diagnostic(name+' tamper denial verified');
    fs.writeFileSync(file,bytes);
  }
  t.diagnostic('Reviewed Node and custody pins verified. Native VerifyTree passed and the missing grant denied startup before operational code loaded.');
});
