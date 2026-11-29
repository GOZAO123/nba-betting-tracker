'use strict';

const {createHash} = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function requireThat(condition, code) {
  if (!condition) throw Object.assign(new Error(code), {code});
}

function exact(value, names) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name));
}

function sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      (typeof value === 'number' && Number.isFinite(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  requireThat(value && typeof value === 'object', 'INVALID_CANONICAL_VALUE');
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

function parse(bytes, limit) {
  requireThat(Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= limit, 'INVALID_INPUT_SIZE');
  let text;
  try { text = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes); }
  catch { requireThat(false, 'INVALID_UTF8'); }

  const whitespace = /[ \t\r\n]*/y;
  const scalar = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;
  const numbers = new WeakMap();
  const witnesses = new WeakMap();
  let offset = 0;
  let remaining = 2200000;
  function spaces() {
    whitespace.lastIndex = offset;
    whitespace.exec(text);
    offset = whitespace.lastIndex;
  }
  function token() {
    spaces();
    scalar.lastIndex = offset;
    const match = scalar.exec(text);
    requireThat(match, 'INVALID_JSON');
    offset = scalar.lastIndex;
    return match[0];
  }
  function value(depth, owner, key) {
    requireThat(depth <= 40 && --remaining > 0, 'JSON_COMPLEXITY_LIMIT');
    spaces();
    const first = text[offset];
    const began = offset;
    if (first !== '{' && first !== '[') {
      const raw = token();
      const decoded = JSON.parse(raw);
      if (typeof decoded === 'number') {
        requireThat(Number.isFinite(decoded), 'INVALID_NUMBER');
        if (owner && (key === 'price' || key === 'handicap')) {
          if (!numbers.has(owner)) numbers.set(owner, Object.create(null));
          numbers.get(owner)[key] = raw;
        }
      }
      return decoded;
    }

    offset++;
    const object = first === '{';
    const result = object ? Object.create(null) : [];
    const end = object ? '}' : ']';
    spaces();
    if (text[offset] === end) {
      offset++;
      return result;
    }
    while (true) {
      if (object) {
        const rawKey = token();
        requireThat(rawKey.startsWith('"') && rawKey.length <= 32768, 'INVALID_JSON_KEY');
        const name = JSON.parse(rawKey);
        requireThat(!Object.hasOwn(result, name), 'DUPLICATE_JSON_PROPERTY');
        spaces();
        requireThat(text[offset++] === ':', 'INVALID_JSON');
        result[name] = value(depth + 1, result, name);
      } else {
        result.push(value(depth + 1));
      }
      spaces();
      const separator = text[offset++];
      if (separator === end) {
        if (object && (Object.hasOwn(result, 'price') || Object.hasOwn(result, 'handicap'))) {
          witnesses.set(result, [began, offset]);
        }
        return result;
      }
      requireThat(separator === ',', 'INVALID_JSON');
    }
  }
  const data = value(0);
  spaces();
  requireThat(offset === text.length, 'INVALID_JSON');
  return {
    data, digest: sha(bytes), lexical: (object, key) => numbers.get(object)?.[key],
    witness(object) {
      const span = witnesses.get(object);
      return span && span[1] - span[0] <= 16384 ? text.slice(...span) : null;
    }
  };
}

function plainPath(location, directory) {
  const target = path.resolve(location);
  let item = target;
  while (true) {
    const stat = fs.lstatSync(item);
    requireThat(!stat.isSymbolicLink() &&
      (directory || item !== target ? stat.isDirectory() : stat.isFile() && stat.nlink === 1),
    'UNSAFE_LOCAL_PATH');
    const parent = path.dirname(item);
    if (parent === item) return target;
    item = parent;
  }
}

function readBounded(file, limit) {
  const target = plainPath(file, false);
  const fd = fs.openSync(target, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    requireThat(size > 0 && size <= limit, 'INVALID_INPUT_SIZE');
    const bytes = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset);
      if (!count) break;
      offset += count;
    }
    requireThat(offset === size, 'LOCAL_INPUT_CHANGED');
    return bytes.subarray(0, offset);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = {canonical, exact, parse, plainPath, readBounded, requireThat, sha};
