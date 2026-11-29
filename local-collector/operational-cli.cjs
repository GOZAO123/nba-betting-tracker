'use strict';

const {requireOperationalRelease} = require('./release-fence.cjs');

async function main(argv = process.argv.slice(2), capability) {
  try {
    requireOperationalRelease(capability);
    // Only a measured launcher session crosses this boundary.
    const {releaseCommand} = require('./release-cli-commands.cjs');
    const {genuineHost} = require('./release-genuine-host.cjs');
    const host = genuineHost(capability);
    host.show(await releaseCommand(argv,host));
    return 0;
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{2,60}$/.test(error.code)
      ? error.code : 'LOCAL_RELEASE_COMMAND_STOPPED';
    process.stdout.write(JSON.stringify({status:'DENIED',code}) + '\n');
    return 1;
  }
}

if (require.main === module) main().then(code => { process.exitCode = code; });
module.exports = {main};
