import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { saveInjuryReports } from '../cloud/daily-run.mjs';

// Synthetic injury reports only.
test('injury reports are copied gzipped, once each; corrupt files are refused', () => {
  const root = mkdtempSync(join(tmpdir(), 'inj-'));
  const from = join(root, 'work'), to = join(root, 'data');
  mkdirSync(from);
  const report = [{ name: 'Test Player', team: 'AAA', status: 'out' }];
  writeFileSync(join(from, 'snapshot-injuries-2026-12-11T11-00-03Z.json'), JSON.stringify(report));
  writeFileSync(join(from, 'other.json'), '{}');
  assert.deepEqual(saveInjuryReports(from, to), { saved: 1 });
  assert.deepEqual(readdirSync(to), ['snapshot-injuries-2026-12-11T11-00-03Z.json.gz']);
  assert.deepEqual(JSON.parse(gunzipSync(readFileSync(join(to, readdirSync(to)[0]))).toString('utf8')), report);
  assert.deepEqual(saveInjuryReports(from, to), { saved: 0 });
  writeFileSync(join(from, 'snapshot-injuries-2026-12-11T23-00-00Z.json'), '{not json');
  assert.throws(() => saveInjuryReports(from, to));
  assert.deepEqual(saveInjuryReports(join(root, 'missing'), to), { saved: 0 });
});
