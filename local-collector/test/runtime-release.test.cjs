'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {sha}=require('../format.cjs');
const {signature}=require('../selection.cjs');
const {runtimeFiles,verifyMeasuredRelease}=require('../release-measurement.cjs');
const {verifyAuthority}=require('../evidence-authority.cjs');
const {verifyAcquisition}=require('../source-acquisition.cjs');
const {releaseCommand}=require('../release-cli-commands.cjs');
const {bootstrapPacket,provision}=require('./authority-fixture.cjs');
const {instant}=require('./release-fixture.cjs');
const guard=require('./offline-guard.cjs');

test('externally pinned measurement rejects tampered, missing and extra files or alternate executable/entrypoint',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'nba75g-measure-'));
  t.after(()=>{assert.equal(path.dirname(root),path.resolve(os.tmpdir()));assert.match(path.basename(root),/^nba75g-measure-[a-zA-Z0-9]+$/);fs.rmSync(root,{recursive:true});});
  const packageRoot=path.join(root,'package');
  fs.mkdirSync(packageRoot);
  const app=path.join(packageRoot,'operational-cli.cjs');
  const staticManifest=path.join(packageRoot,'source-reuse.json');
  const executable=path.join(root,'node.exe');
  fs.writeFileSync(app,'synthetic entry');
  fs.writeFileSync(staticManifest,JSON.stringify({staticDependencies:{'operational-cli.cjs':{sha256:sha(fs.readFileSync(app))}}}));
  fs.writeFileSync(executable,'synthetic executable');
  const m={version:1,release:'a'.repeat(40),entrypoint:'operational-cli.cjs',policy:'PERSISTENT_CREDENTIAL_ISOLATION_V1',
    runtime:{platform:'win32',arch:'x64',node:'22.23.4'},executable:sha(fs.readFileSync(executable)),
    files:Object.fromEntries(runtimeFiles(packageRoot).map(n=>[n,sha(fs.readFileSync(path.join(packageRoot,n)))]))};
  const bytes=()=>Buffer.from(JSON.stringify(m));
  const original=bytes(),pin=sha(original);
  const check=()=>verifyMeasuredRelease(packageRoot,executable,original,pin);
  assert.equal(check().release,m.release);
  m.release='b'.repeat(40);
  assert.throws(()=>verifyMeasuredRelease(packageRoot,executable,bytes(),pin),/RELEASE_MEASUREMENT_UNAPPROVED/);
  m.entrypoint='cli.cjs';
  assert.throws(()=>verifyMeasuredRelease(packageRoot,executable,bytes(),sha(bytes())),/RELEASE_MEASUREMENT_INVALID/);
  fs.writeFileSync(app,'modified');assert.throws(check,/RELEASE_SOURCE_MISMATCH/);
  fs.unlinkSync(app);assert.throws(check,/RELEASE_INVENTORY_MISMATCH/);
  fs.writeFileSync(app,'synthetic entry');
  const unexpected=path.join(packageRoot,'extra.cjs');
  fs.writeFileSync(unexpected,'extra');assert.throws(check,/RELEASE_INVENTORY_MISMATCH/);
  fs.unlinkSync(unexpected);
  fs.writeFileSync(executable,'alternate');assert.throws(check,/RELEASE_EXECUTABLE_MISMATCH/);
});
test('recently reviewed stale evidence and future capture are rejected even with a valid independent pin',()=>{
  const id=randomUUID();
  const {packet}=bootstrapPacket(id);
  for(const capturedAt of [instant-300000,instant+1]){
    const trust=provision(packet,undefined,{},2);
    const active=trust.current();
    active.manifest.sources.scoreboard.capturedAt=capturedAt;
    trust.current=()=>({...active,pin:signature(active.manifest)});
    assert.throws(()=>verifyAuthority(trust,packet,true,id,instant),/AUTHORITY_CAPTURE_TIME_INVALID/);
  }
});
test('legacy synthetic manifests cannot qualify as capture-verified or genuine authority',()=>{
  const id=randomUUID(),{packet}=bootstrapPacket(id);
  const trust=provision(packet);
  assert.throws(()=>verifyAuthority({...trust,requireCaptureTimes:true},packet,true,id,instant),/AUTHORITY_REJECTED/);
  assert.throws(()=>verifyAuthority(trust,packet,false,id,instant),/AUTHORITY_REJECTED/);
  assert.throws(()=>verifyAuthority(undefined,packet,true,id,instant),/AUTHORITY_UNPROVISIONED/);
});
test('bootstrap command denies alternate purpose and missing authority before prompt or run',async t=>{
  const id=randomUUID(),{packet}=bootstrapPacket(id);
  provision(packet);
  const folder=fs.mkdtempSync(path.join(os.tmpdir(),'nba75g-cmd-'));
  t.after(()=>{assert.equal(path.dirname(folder),path.resolve(os.tmpdir()));assert.match(path.basename(folder),/^nba75g-cmd-[a-zA-Z0-9]+$/);fs.rmSync(folder,{recursive:true});});
  const file=path.join(folder,'packet.json');
  fs.writeFileSync(file,JSON.stringify(packet));
  const host={synthetic:true,now:()=>instant,prompt:assert.fail,run:assert.fail,open:()=>({
    read:()=>({rows:{installation:[{id}]}}),close(){},checkAuthority(){return undefined;}
  })};
  await assert.rejects(releaseCommand(['run','source',file],host),/BOOTSTRAP_PURPOSE_REQUIRED/);
  await assert.rejects(releaseCommand(['run','bootstrap',file],host),/AUTHORITY_UNPROVISIONED/);
  assert.throws(()=>verifyAcquisition(packet,true,instant),/AUTHORITY_UNPROVISIONED/);
  assert.equal(guard.count(),0);
});
