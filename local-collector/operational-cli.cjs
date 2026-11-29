'use strict';

const {requireOperationalRelease} = require('./release-fence.cjs');

async function main(argv = process.argv.slice(2)) {
  try {
    requireOperationalRelease();
    // No command, credential, folder or I/O dependency is loaded before the
    // compiled release fence. There is no flag or environment override.
    const {releaseCommand} = require('./release-cli-commands.cjs');
    const {genuineHost} = require('./release-genuine-host.cjs');
    const host = genuineHost();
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
