import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { copyHockeyOdds } from '../hockey/odds-copy.mjs';

test('closing price histories: stored ones copied once, failed ones noted, read-only store', async () => {
  const gz = (o) => gzipSync(Buffer.from(JSON.stringify(o))).toString('base64');
  const docs = {
    '_internal/hockeyOddsSetup': { tournaments: { NHL: 1 } },
    'hockeyClosing/111': { stored: true, attempts: 1, slateDay: '2026-12-19', gzip: gz({ fixtureId: '111', markets: {} }) },
    'hockeyClosing/222': { stored: false, attempts: 2, error: 'HTTP 404', slateDay: '2026-12-19' },
    'hockeyClosing/333': { stored: false, attempts: 1 },
  };
  let gets = 0;
  const store = { get: async (p) => { if (p.startsWith('hockeyClosing/')) gets++; return docs[p] ? { data: docs[p] } : null; }, listIds: async () => ['111', '222', '333', '../bad'] };
  const dir = mkdtempSync(join(tmpdir(), 'hk-'));
  const r = await copyHockeyOdds(store, dir, [], () => {});
  assert.deepEqual([r.closing, r.closingFailed], [1, 1]);
  const cdir = join(dir, 'raw', 'hockey', 'odds', 'closing');
  assert.deepEqual(JSON.parse(gunzipSync(readFileSync(join(cdir, '111.json.gz')))).fixtureId, '111');
  assert.ok(existsSync(join(cdir, '222.failed.json')));
  assert.deepEqual(readdirSync(cdir).sort(), ['111.json.gz', '222.failed.json'], '333 still being tried; bad id ignored');
  const before = gets;
  const again = await copyHockeyOdds(store, dir, [], () => {});
  assert.deepEqual([again.closing, again.closingFailed], [0, 0]);
  assert.equal(gets - before, 1, 'only the unfinished 333 is read again');
});
