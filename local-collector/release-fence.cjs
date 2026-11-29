'use strict';

// Only the verified in-memory loader supplies this private module context.
const admit = module.releaseContext;
function requireOperationalRelease(capability,installation,purpose) {
  if (admit) return admit(capability,installation,purpose);
  throw Object.assign(Error('GENUINE_DISPATCH_RELEASE_BLOCKED'), {code:'GENUINE_DISPATCH_RELEASE_BLOCKED'});
}
module.exports = {requireOperationalRelease};
