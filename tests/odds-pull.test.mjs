import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { recentSlateDays, fileStamp, pullSnapshots } from '../odds/pull-snapshots.mjs';

test('slate days and file names', () => {
  assert.deepEqual(recentSlateDays(Date.parse('2026-12-09T05:00:00Z'), 2), ['2026-12-08', '2026-12-07']);
  assert.deepEqual(recentSlateDays(Date.parse('2026-12-09T12:00:00Z'), 1), ['2026-12-09']);
  assert.equal(fileStamp('2026-12-09T11:00:05.123Z'), '2026-12-09T11-00-05Z');
});

test('snapshots are copied once, read-only, with the same content as a manual request (SYNTHETIC)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pull-'));
  const dir = join(root, 'odds');
  try {
    const payload = JSON.stringify([{ fixtureId: 'x' }]);
    const requests = [];
    const fetchImpl = async (url, options) => {
      requests.push({ url, method: options?.method ?? 'GET', auth: options.headers.Authorization });
      if (url.endsWith('/betanoSnapshots/2026-12-09-morning')) return { status: 200, ok: true, json: async () => ({ fields: { injuries: { arrayValue: { values: [
        { mapValue: { fields: { n: { stringValue: 'Gamma Tester' }, t: { stringValue: 'GSW' }, s: { stringValue: 'out' } } } }] } } } }) };
      if (!url.endsWith('/betanoSnapshotsRaw/2026-12-09-morning')) return { status: 404, ok: false };
      return { status: 200, ok: true, json: async () => ({ fields: {
        takenAt: { stringValue: '2026-12-09T11:00:05.123Z' }, gzip: { bytesValue: gzipSync(payload).toString('base64') } } }) };
    };
    const args = { days: 1, rawDir: dir, nowMs: Date.parse('2026-12-09T20:00:00Z'), fetchImpl, token: () => 'SYNTHETIC', log: () => {} };
    const first = await pullSnapshots(args);
    assert.deepEqual(first, { saved: ['2026-12-09-morning'], skipped: [], missing: ['2026-12-09-early', '2026-12-09-mid', '2026-12-09-final', '2026-12-09-closing'] });
    assert.deepEqual(readdirSync(dir), ['odds-by-tournaments-132-betano.pt-2026-12-09T11-00-05Z.json']);
    assert.equal(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8'), payload);
    assert.ok(requests.every(r => r.method === 'GET' && r.auth === 'Bearer SYNTHETIC'));
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'injuries', 'snapshot-injuries-2026-12-09T11-00-05Z.json'), 'utf8')),
      [{ name: 'Gamma Tester', team: 'GSW', status: 'out' }]);
    const second = await pullSnapshots(args);
    assert.deepEqual(second.skipped, ['2026-12-09-morning']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
