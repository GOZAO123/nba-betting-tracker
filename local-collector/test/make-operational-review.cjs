'use strict';
const guard = require('./offline-guard.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {randomBytes} = require('node:crypto');
const {initialize,openState,syntheticSnapshot} = require('../state.cjs');
const {runOperationalRehearsal} = require('../operational.cjs');
const {exportBundle,verifyFile} = require('../evidence.cjs');
const {packetFor,injectedRequest} = require('./operational-fixture.cjs');

async function main() {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(),'nba73-review-'));
  const now = Date.parse('2026-11-29T12:00:00Z');
  const db = path.join(temp,'state');
  const init = initialize(db,now);
  const state = openState(db,{wall:()=>now,elapsed:()=>0});
  try {
    state.activate('ACTIVATE SYNTHETIC',syntheticSnapshot);
    const receipts=[];
    for (const mode of ['fresh','bound']) {
      const {packet,fixture} = packetFor(mode,now,init.id);
      const input = Buffer.from(randomBytes(24).toString('hex'));
      const result = await runOperationalRehearsal(state,packet,'RUN OPERATIONAL REHEARSAL',
        {now:()=>now,readHidden:()=>input,request:injectedRequest(fixture)});
      assert.equal(result.status,'COMPLETE');
      assert.ok(input.every(byte=>!byte));
      receipts.push({mode,...result});
    }
    assert.equal(state.read().status.reserved,5);
    const output=path.join(temp,'evidence.json');
    const checked=exportBundle(state,output);
    assert.deepEqual(checked,verifyFile(output));
    assert.equal(guard.count(),0);
    process.stdout.write(JSON.stringify({receipts,checked,externalRequests:0,
      evidence:fs.readFileSync(output,'utf8')})+'\n');
  } finally {
    state.close();
    assert.equal(path.dirname(temp),path.resolve(os.tmpdir()));
    assert.match(path.basename(temp),/^nba73-review-[a-zA-Z0-9]+$/);
    fs.rmSync(temp,{recursive:true});
  }
}
main().catch(()=>{process.stderr.write('OPERATIONAL_REVIEW_STOPPED\n');process.exitCode=1;});
