// NBA-33 step 1: export the old research ledger (users/{uid}/propResearchLedger) before it is
// retired. Read-only: nothing in Firestore is written or deleted. The owner's UID is replaced by
// "[owner]" everywhere, so the export can be committed to the private data repo.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { accessToken } from './google-auth.mjs';
import { firestore } from './firestore-rest.mjs';

// Replace every occurrence of the UID in keys and string values.
export function scrub(value, uid) {
  if (typeof value === 'string') return value.split(uid).join('[owner]');
  if (Array.isArray(value)) return value.map(v => scrub(v, uid));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k, uid), scrub(v, uid)]));
  }
  return value;
}

export async function exportLedger({ serviceAccount, outFile, nowMs = Date.now(), fetchImpl = fetch, log = console.log }) {
  const db = firestore(await accessToken(serviceAccount, { fetchImpl }), { fetchImpl });
  const uids = await db.listIds('users');
  if (uids.length !== 1) throw new Error(`Expected exactly one app user, found ${uids.length}. Nothing exported.`);
  const records = await db.list(`users/${uids[0]}/propResearchLedger`);
  const exported = scrub({
    schemaVersion: 1,
    exportedAt: new Date(nowMs).toISOString(),
    source: 'users/[owner]/propResearchLedger',
    note: 'Old research ledger (manual captures, Nov 2026), exported before it was retired (NBA-33). Frozen fields are unchanged.',
    count: records.length,
    records: records.sort((a, b) => a.id.localeCompare(b.id))
  }, uids[0]);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, JSON.stringify(exported, null, 2) + '\n');
  // Counts only in the log: no names, prices or IDs.
  log(`Exported ${records.length} ledger records to ${outFile}.`);
  return { count: records.length };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: 'exports/research-ledger.json' } } });
  const key = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!key) { console.error('FIREBASE_SERVICE_ACCOUNT is not set.'); process.exit(1); }
  exportLedger({ serviceAccount: JSON.parse(key), outFile: values.out })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
