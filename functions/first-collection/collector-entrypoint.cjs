'use strict';

module.exports = function disabledCollector() {
  return {status: 'DENIED', code: 'DISABLED'};
};
