import crypto from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const sourcePrefix = '{"contract":"nba-historical-synthetic-v2","synthetic":true,';
const isArtifact = path => typeof path === 'string' && /[/\\]artifacts[/\\][a-f0-9]{64}$/.test(path);

// Test and benchmark instrumentation only. Use in an isolated synchronous scope.
export function artifactWork(operation) {
  const descriptorOpen = fs.openSync;
  const readFile = fs.readFileSync;
  const createHash = crypto.createHash;
  const parse = JSON.parse;
  const counts = { reads: 0, hashes: 0, parses: 0 };
  let nestedRead = 0;
  try {
    fs.openSync = function (path, ...args) {
      if (!nestedRead && isArtifact(path)) counts.reads++;
      return descriptorOpen.call(this, path, ...args);
    };
    fs.readFileSync = function (path, ...args) {
      if (isArtifact(path)) counts.reads++;
      nestedRead++;
      try { return readFile.call(this, path, ...args); } finally { nestedRead--; }
    };
    crypto.createHash = function (...args) {
      const hash = createHash.apply(this, args);
      const update = hash.update;
      hash.update = function (input, ...rest) {
        if (Buffer.isBuffer(input) && input.subarray(0, sourcePrefix.length).toString() === sourcePrefix) counts.hashes++;
        return update.call(this, input, ...rest);
      };
      return hash;
    };
    JSON.parse = function (input, ...args) {
      if (typeof input === 'string' && input.startsWith(sourcePrefix)) counts.parses++;
      return parse.call(this, input, ...args);
    };
    syncBuiltinESMExports();
    return { result: operation(), counts };
  } finally {
    fs.openSync = descriptorOpen;
    fs.readFileSync = readFile;
    crypto.createHash = createHash;
    JSON.parse = parse;
    syncBuiltinESMExports();
  }
}
