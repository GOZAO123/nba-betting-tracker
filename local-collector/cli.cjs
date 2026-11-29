'use strict';

const path = require('node:path');
const {createInterface} = require('node:readline/promises');
const {stdin, stdout} = require('node:process');
const {initialize, openState, syntheticSnapshot} = require('./state.cjs');
const {syntheticFixture} = require('./fixture.cjs');
const {runSynthetic} = require('./collector.cjs');
const {exportBundle, verifyFile} = require('./evidence.cjs');
const {requireThat} = require('./format.cjs');

const {privateFolder, stateName} = require('./windows-acl.cjs');
const usage = 'Usage: node cli.cjs init | status | activate | refresh | run fresh | run bound | seal | recover | export <new-file> | verify <file>';
const show = value => stdout.write(JSON.stringify(value, null, 2) + '\n');

async function prompt(question) {
  requireThat(stdin.isTTY && stdout.isTTY, 'INTERACTIVE_CONSOLE_REQUIRED');
  const reader = createInterface({input: stdin, output: stdout});
  try { return await reader.question(question + '\n> '); }
  finally { reader.close(); }
}

async function main([command, argument, ...additional]) {
  const takesArgument = ['run', 'export', 'verify'].includes(command);
  if (additional.length || Boolean(argument) !== takesArgument ||
      !['init','status','activate','refresh','run','seal','recover','export','verify'].includes(command) ||
      (command === 'run' && !['fresh', 'bound'].includes(argument))) {
    stdout.write(usage + '\n');
    process.exitCode = 1;
    return;
  }
  if (command === 'verify') return show(verifyFile(argument));
  requireThat(process.platform === 'win32' && path.isAbsolute(process.env.LOCALAPPDATA ?? ''),
    'WINDOWS_USER_PROFILE_REQUIRED');
  const folder = path.join(process.env.LOCALAPPDATA, stateName);
  if (command === 'init') {
    requireThat(await prompt('Create this synthetic-only state, initially DISABLED? Type INIT SYNTHETIC.') === 'INIT SYNTHETIC',
      'OWNER_CONFIRMATION_REQUIRED');
    privateFolder('Create', folder);
    return show(initialize(folder, Date.now(), true));
  }
  privateFolder('Verify', folder);
  const state = openState(folder);
  try {
    if (command === 'recover') {
      const answer = await prompt('Review the interrupted state with all collectors stopped. To quarantine or reconcile and seal, type RECOVER AND SEAL.');
      return show(state.recover(answer));
    }
    show(state.read().status);
    if (command === 'activate') return show(state.activate(await prompt('Type ACTIVATE SYNTHETIC.'), syntheticSnapshot));
    if (command === 'refresh') return show(state.updateAllowance(await prompt('Type REFRESH SYNTHETIC.'), syntheticSnapshot));
    if (command === 'seal') return show(state.seal(await prompt('Cancel further admission and persist the seal. Type SEAL SYNTHETIC.')));
    if (command === 'export') return show(exportBundle(state, argument));
    if (command !== 'run') return;
    const scenario = syntheticFixture(argument, Date.now());
    show({synthetic: true, scope: scenario.scope, mapping: scenario.mapping.pairs,
      playerIdentity: scenario.receipt.record.espn, cutOffUtc: new Date(scenario.scope.start - 300000).toISOString()});
    if (argument === 'fresh') {
      requireThat(await prompt('Approve one synthetic ESPN NBA scoreboard request? Type APPROVE SYNTHETIC ESPN.') === 'APPROVE SYNTHETIC ESPN',
        'ESPN_APPROVAL_REQUIRED');
    }
    const answer = await prompt('Approve exactly the synthetic scope shown? Type RUN SYNTHETIC.');
    show(runSynthetic(state, scenario, answer));
  } finally { state.close(); }
}

if (require.main === module) {
  main(process.argv.slice(2)).catch(error => {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.code)
      ? error.code : 'LOCAL_COMMAND_STOPPED';
    stdout.write(JSON.stringify({synthetic: true, status: 'DENIED', code}) + '\n');
    process.exitCode = 1;
  });
}
