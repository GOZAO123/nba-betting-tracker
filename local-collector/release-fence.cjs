'use strict';

// This candidate never issues a production dispatch capability. The genuine
// CLI intentionally has no option parsing, intake, state access or connector.
function requireOperationalRelease() {
  throw Object.assign(Error('GENUINE_DISPATCH_RELEASE_BLOCKED'), {code:'GENUINE_DISPATCH_RELEASE_BLOCKED'});
}
module.exports = {requireOperationalRelease};
