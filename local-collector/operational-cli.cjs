'use strict';
const {requireOperationalRelease} = require('./release-fence.cjs');

function main() {
  try { requireOperationalRelease(); } catch {
    process.stdout.write('{"status":"DENIED","code":"GENUINE_DISPATCH_RELEASE_BLOCKED"}\n');
    return 1;
  }
  return 1;
}

if (require.main === module) process.exitCode = main();
module.exports = {main};
