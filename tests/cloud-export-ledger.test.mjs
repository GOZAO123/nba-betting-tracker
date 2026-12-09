// SYNTHETIC only: no real Firestore, key or UID.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encode } from '../cloud/firestore-rest.mjs';
import { exportLedger, scrub } from '../cloud/export-ledger.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = { client_email: 'runner@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
const UID = 'SYNTHETICUID123';

function fakeCloud() {
  const calls = [];
  const ledger = [
    { name: `x/users/${UID}/propResearchLedger/b-rec`, createTime: '2026-11-10T10:00:00Z', fields: encode({ player: 'Beta Tester', line: 26.5, owner: UID, status: 'SETTLED' }).mapValue.fields },
    { name: `x/users/${UID}/propResearchLedger/a-rec`, fields: encode({ player: 'Alpha Tester', line: 20.5, path: `users/${UID}/x` }).mapValue.fields }
  ];
  const fetchImpl = async (url, options = {}) => {
    calls.push([options.method ?? 'GET', String(url)]);
    if (String(url).includes('oauth2')) return { ok: true, status: 200, json: async () => ({ access_token: 'T', expires_in: 3600 }) };
    if (String(url).endsWith('/users?pageSize=100&showMissing=true&mask.fieldPaths=__name__')) return { ok: true, status: 200, json: async () => ({ documents: [{ name: `x/users/${UID}` }] }) };
    if (String(url).includes('/propResearchLedger?pageSize=100')) {
      const second = String(url).includes('pageToken=p2');
      return { ok: true, status: 200, json: async () => (second ? { documents: [ledger[1]] } : { documents: [ledger[0]], nextPageToken: 'p2' }) };
    }
    return { ok: false, status: 500, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

test('exports every ledger record across pages, read-only, with the UID replaced', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  try {
    const cloud = fakeCloud();
    const out = join(dir, 'exports', 'research-ledger.json');
    const logs = [];
    const result = await exportLedger({ serviceAccount: SA, outFile: out, nowMs: Date.parse('2026-12-09T23:50:00Z'), fetchImpl: cloud.fetchImpl, log: m => logs.push(m) });
    assert.equal(result.count, 2);
    const text = readFileSync(out, 'utf8');
    assert.ok(!text.includes(UID), 'UID never written');
    const file = JSON.parse(text);
    assert.deepEqual(file.records.map(r => r.id), ['a-rec', 'b-rec']);
    assert.equal(file.records[1].data.owner, '[owner]');
    assert.equal(file.records[0].data.path, 'users/[owner]/x');
    assert.equal(file.records[1].data.line, 26.5);
    assert.ok(cloud.calls.filter(([, u]) => !u.includes('oauth2')).every(([m]) => m === 'GET'), 'only reads');
    assert.ok(logs.every(l => !l.includes(UID) && !l.includes('Tester')));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('scrub replaces the UID in keys and nested values only', () => {
  assert.deepEqual(scrub({ [UID]: [UID, 'a', 3, null] }, UID), { '[owner]': ['[owner]', 'a', 3, null] });
});
