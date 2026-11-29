'use strict';

const guard = require('./offline-guard.cjs');
const fs = require('node:fs');
const {openState} = require('../state.cjs');
const {runSynthetic} = require('../collector.cjs');
const {syntheticFixture} = require('../fixture.cjs');

function pauseForKill(phase, adapterCalls) {
  fs.writeSync(1, JSON.stringify({phase, adapterCalls}) + '\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8000);
  throw new Error('CRASH_REHEARSAL_TIMEOUT');
}

async function readInput() {
  let text = '';
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 4096) throw new Error('INPUT_LIMIT');
  }
  return JSON.parse(text);
}
async function main() {
  const input = await readInput();
  if (input.action === 'tripwire') {
    try { globalThis.fetch('https://invalid.invalid/'); } catch {}
    process.stdout.write(JSON.stringify({attempts: guard.count()}) + '\n');
    return;
  }
  if (input.action === 'continuity-bootstrap' || input.action === 'continuity-arm') {
    const {openReleaseRehearsal}=require('../state.cjs');
    const {bootstrapPacket,provision}=require('./authority-fixture.cjs');
    const {instant,confirmation,deps}=require('./release-fixture.cjs');
    const {runAcquisitionRehearsal}=require('../operational.cjs');
    const {packet,fixture}=bootstrapPacket(input.installation);
    const authority=provision(packet,undefined,{event:input.event});
    const state=openReleaseRehearsal(input.folder,{wall:()=>instant,elapsed:()=>0,authority});
    try {
      state.armReleaseRehearsal(confirmation(packet,'BOOTSTRAP'),packet,'BOOTSTRAP');
      const result=input.action==='continuity-arm' ? 'ARMED' :
        (await runAcquisitionRehearsal(state,packet,'RUN SOURCE REHEARSAL',deps(fixture))).status;
      process.stdout.write(JSON.stringify({result,event:input.event}));
    } catch(error) {
      process.stdout.write(JSON.stringify({result:error.code}));
    } finally { state.close(); }
    return;
  }
  if (input.action === 'release-crash') {
    const {openReleaseRehearsal}=require('../state.cjs');
    const {runOperationalRehearsal}=require('../operational.cjs');
    const {packetFor,injectedRequest}=require('./operational-fixture.cjs');
    const {confirmation,fake}=require('./release-fixture.cjs');
    let calls=0, confirms=0;
    const authority=openReleaseRehearsal(input.folder,{wall:()=>input.now,elapsed:()=>0,fault(phase){
      if(phase===input.phase && (phase!=='CONFIRMED:before-ack'||++confirms===2)){
        pauseForKill(phase,calls);
      }
    }});
    try{
      const id=authority.read().rows.installation[0].id;
      const {packet,fixture}=packetFor('bound',input.now,id);
      authority.armReleaseRehearsal(confirmation(packet,'OBSERVATION'),packet,'OBSERVATION');
      await runOperationalRehearsal(authority,packet,'RUN OPERATIONAL REHEARSAL',{
        now:()=>input.now,readHidden:fake,request:injectedRequest(fixture,{onRequest(){calls++;}})
      });
    }finally{authority.close();}
    return;
  }
  if (input.action === 'operational-crash') {
    const {runOperationalRehearsal} = require('../operational.cjs');
    const {packetFor, injectedRequest} = require('./operational-fixture.cjs');
    const {randomBytes} = require('node:crypto');
    let calls = 0;
    const authority = openState(input.folder, {wall: () => input.now, elapsed: () => 0,
      fault(phase) {
        if (phase === input.phase) pauseForKill(phase, calls);
      }});
    try {
      const installId = authority.read().rows.installation[0].id;
      const {packet,fixture} = packetFor('fresh',input.now,installId);
      await runOperationalRehearsal(authority,packet,'RUN OPERATIONAL REHEARSAL',{
        now:()=>input.now,readHidden:()=>Buffer.from(randomBytes(24).toString('hex')),
        request:injectedRequest(fixture,{onRequest() {
          calls++;
          if (input.phase === 'ASYNC_SOCKET_START') pauseForKill(input.phase,calls);
        }})
      });
    } finally { authority.close(); }
    return;
  }
  const scenario = syntheticFixture('fresh', input.now);
  const state = openState(input.folder, {
    wall: () => input.now, elapsed: () => 0,
    fault(phase) {
      if (input.action === 'crash' && phase === input.phase) {
        pauseForKill(phase, calls);
      }
    }
  });
  let calls = 0;
  const submit = scenario.response;
  scenario.response = key => {
    calls++;
    return submit(key);
  };
  try {
    if (input.action === 'claim') {
      try {
        const id = state.reserve(input.approval, scenario.scope, 'RUN SYNTHETIC');
        process.stdout.write(JSON.stringify({status: 'HELD', id, pid: process.pid}) + '\n');
        setInterval(() => {}, 1000);
      } catch (error) {
        process.stdout.write(JSON.stringify({status: 'DENIED', code: error.code, pid: process.pid}) + '\n');
      }
    } else if (input.action === 'crash') {
      runSynthetic(state, scenario, 'RUN SYNTHETIC', {now: () => input.now,
        onResponse(profile) {
          if (input.phase === 'after-mock-before-confirm' && profile === 'fixtures') {
            pauseForKill(input.phase, calls);
          }
        },
        onReserved() {
          if (input.phase === 'before-burn') {
            pauseForKill('before-burn', calls);
          }
        }});
    }
  } catch (error) {
    if (input.action !== 'crash') throw error;
  } finally {
    state.close();
  }
}
main().catch(() => { process.exitCode = 1; });
