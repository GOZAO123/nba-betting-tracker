'use strict';

module.exports = function disabledProviderBroker() {
  return {status: 'DENIED', code: 'DISABLED'};
};
