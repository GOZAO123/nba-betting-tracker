'use strict';

// Only used by the real Windows synthetic CLI rehearsal.
const path = require('node:path');
const {enableInteractiveAcl} = require('./offline-guard.cjs');
const local = process.env.LOCALAPPDATA;
if (!path.isAbsolute(local ?? '') || !/^nba72-console-[a-f0-9]{32}$/.test(path.basename(local))) {
  throw Error('SYNTHETIC_CONSOLE_DIRECTORY_REQUIRED');
}
enableInteractiveAcl(local);
