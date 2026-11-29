'use strict';

const path = require('node:path');
const {createInterface} = require('node:readline/promises');
const {stdin,stdout} = require('node:process');
const {requireOperationalRelease} = require('./release-fence.cjs');
const {requireThat} = require('./format.cjs');
const {initializeGenuine,openGenuineState} = require('./state.cjs');
const {privateFolder,genuineStateName} = require('./windows-acl.cjs');
const {runGenuineTrial} = require('./operational.cjs');
const {localAuthority} = require('./evidence-authority.cjs');

function genuineHost(capability) {
  const release = requireOperationalRelease(capability);
  requireThat(process.platform === 'win32' && path.isAbsolute(process.env.LOCALAPPDATA ?? ''),'WINDOWS_USER_PROFILE_REQUIRED');
  const folder = path.join(process.env.LOCALAPPDATA,genuineStateName);
  return {
    synthetic:false, now:Date.now,
    show: value => stdout.write(JSON.stringify(value,null,2) + '\n'),
    async prompt(question) {
      requireThat(stdin.isTTY && stdout.isTTY,'INTERACTIVE_CONSOLE_REQUIRED');
      const reader = createInterface({input:stdin,output:stdout});
      try { return await reader.question(question + '\n> '); }
      finally { reader.close(); }
    },
    initialize() {
      requireOperationalRelease(capability,release.installation,'INIT');
      privateFolder('Create',folder);
      return initializeGenuine(folder,Date.now(),true,capability);
    },
    checkEvidencePath(file) {
      const name = path.basename(file);
      requireThat(path.dirname(path.resolve(file)).toLowerCase() === path.resolve(folder).toLowerCase() &&
        /^[a-z0-9][a-z0-9._-]{0,119}\.json$/i.test(name) &&
        !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(name),
        'GENUINE_EVIDENCE_DIRECTORY_REQUIRED');
      privateFolder('Verify',folder);
    },
    open() {
      privateFolder('Verify',folder);
      return openGenuineState(folder,{capability,authority:localAuthority(folder,release.release)});
    },
    arm:(state,confirmation,packet,purpose) => state.armGenuine(confirmation,packet,purpose),
    run:async (state,packet,kind) => {
      const abort = new AbortController();
      const cancel = () => abort.abort();
      process.once('SIGINT',cancel);
      try {
        return await runGenuineTrial(state,packet,'RUN APPROVED GENUINE TRIAL',abort.signal,kind !== 'observation',capability);
      } finally { process.removeListener('SIGINT',cancel); }
    }
  };
}
module.exports = {genuineHost};
