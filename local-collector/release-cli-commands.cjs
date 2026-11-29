'use strict';

const path = require('node:path');
const {requireThat} = require('./format.cjs');
const {verifyOperationalIntake,readOperationalPacket} = require('./operational-intake.cjs');
const {verifyAcquisition} = require('./source-acquisition.cjs');
const {exportBundle} = require('./evidence.cjs');
const {PLANS} = require('./transport.cjs');
const purposes = Object.freeze({bootstrap:'BOOTSTRAP',source:'SOURCE_ACQUISITION',observation:'OBSERVATION'});

async function releaseCommand(argv, host) {
  const [command, type, file] = argv;
  if (command === 'init') {
    requireThat(argv.length === 1 && await host.prompt('Type INIT GENUINE') === 'INIT GENUINE',
      'OWNER_CONFIRMATION_REQUIRED');
    return host.initialize();
  }
  if (command === 'validate' || command === 'arm' || command === 'run') {
    requireThat(argv.length === 3 && Object.hasOwn(purposes,type) && path.isAbsolute(file),
      'RELEASE_COMMAND_ARGUMENTS');
    const purpose = purposes[type];
    host.checkEvidencePath?.(file);
    const packet = readOperationalPacket(file);
    requireThat(packet?.scope && (type === 'bootstrap') === (packet.scope.mode === 'bootstrap'),
      'BOOTSTRAP_PURPOSE_REQUIRED');
    const state = host.open();
    try {
      const now = host.now();
      const data = state.read();
      requireThat(data.rows.installation[0].id === packet.approval?.installationId,'OPERATIONAL_INSTALLATION_MISMATCH');
      const token = state.checkAuthority(packet,now,command !== 'run');
      const approved = (type === 'observation' ? verifyOperationalIntake : verifyAcquisition)(packet,host.synthetic,now,token);
      const display = {purpose, approval:approved.approval.id, scope:approved.scope,
        scopeDigest:approved.approval.scopeDigest, supportDigest:approved.approval.supportDigest,
        installationId:approved.approval.installationId,
        profiles:approved.plan ?? PLANS[approved.scope.mode], providerMax:approved.approval.providerMax, espnMax:approved.approval.espnMax};
      if (command === 'validate') return display;
      host.show(display);
      const action = (command === 'arm' ? 'ARM ' : 'RUN ') + purpose + ' ' + approved.approval.scopeDigest;
      const answer = await host.prompt('Type ' + action);
      requireThat(answer === action, 'OWNER_CONFIRMATION_REQUIRED');
      if (command === 'arm') return host.arm(state,answer,packet,purpose);
      return await host.run(state,packet,type);
    } finally { state.close(); }
  }
  requireThat(['status','seal','recover','export','revoke'].includes(command) &&
    (command === 'export' ? argv.length === 2 && path.isAbsolute(type) : argv.length === 1),
  'RELEASE_COMMAND_ARGUMENTS');
  if (command === 'export') host.checkEvidencePath?.(type);
  const state = host.open();
  try {
    if (command === 'status') {
      const data = state.read();
      return {...data.status, installationId:data.rows.installation[0].id};
    }
    if (command === 'export') return exportBundle(state,type);
    if (command === 'revoke') return state.revokeRelease(await host.prompt('Type REVOKE RELEASE GRANT'));
    if (command === 'seal') {
      const phrase = host.synthetic ? 'SEAL SYNTHETIC' : 'SEAL GENUINE';
      return state.seal(await host.prompt('Type ' + phrase));
    }
    return state.recover(await host.prompt('Type RECOVER AND SEAL'));
  } finally { state.close(); }
}

module.exports = {releaseCommand};
