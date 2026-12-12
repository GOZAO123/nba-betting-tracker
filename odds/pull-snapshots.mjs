#!/usr/bin/env node
// Copy the automatic Betano snapshots (NBA-19) from Firestore to this PC, read-only.
//
//   node odds/pull-snapshots.mjs [--days 3] [--raw-dir data/raw/odds]
//
// Each snapshot's original OddsPapi response is written as
// data/raw/odds/odds-by-tournaments-132-betano.pt-<taken at>.json, the same name and content
// as a manual request, so `daily-board.mjs --latest` picks the newest one. Files already on
// the PC are skipped. No OddsPapi request is made.
//
// Sign-in: the Google Cloud SDK's own login (`gcloud auth login`). The access token is used
// in memory for these reads only and never written or printed.

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const PROJECT = 'nba-betting-tracker-3979d';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
const KINDS = ['morning', 'early', 'mid', 'final', 'closing'];   // morning: NBA-19 days before 13 Dec 2026
const injuryDir = rawDir => join(rawDir, '..', 'injuries');

// Slate days (06:00–06:00 Lisbon) from today back, newest first.
export function recentSlateDays(nowMs, days) {
  const lisbonDate = ms => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  const lisbonHour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Lisbon', hour: '2-digit', hourCycle: 'h23' }).format(new Date(nowMs)));
  const start = lisbonHour >= 6 ? nowMs : nowMs - 7 * 3600000;
  return Array.from({ length: days }, (_, i) => lisbonDate(start - i * 86400000));
}

// "2026-12-09T11:00:05.123Z" -> "2026-12-09T11-00-05Z", the manual files' format.
export const fileStamp = iso => iso.replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');

function accessToken() {
  try {
    return execSync('gcloud auth print-access-token', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error('Could not get a Google sign-in from the Cloud SDK. Run "gcloud auth login" once, then try again.');
  }
}

export async function pullSnapshots({ days = 3, rawDir = 'data/raw/odds', nowMs = Date.now(), fetchImpl = fetch, token = accessToken, log = console.log } = {}) {
  const auth = token();
  const headers = { Authorization: `Bearer ${auth}`, 'x-goog-user-project': PROJECT };
  mkdirSync(rawDir, { recursive: true });
  const result = { saved: [], skipped: [], missing: [] };
  for (const day of recentSlateDays(nowMs, days)) {
    for (const kind of KINDS) {
      const id = `${day}-${kind}`;
      const response = await fetchImpl(`${BASE}/betanoSnapshotsRaw/${id}`, { headers });
      if (response.status === 404) { result.missing.push(id); continue; }
      if (!response.ok) throw new Error(`Firestore read failed for ${id}: HTTP ${response.status}.`);
      const doc = await response.json();
      const takenAt = doc.fields?.takenAt?.stringValue;
      const gzip = doc.fields?.gzip?.bytesValue;
      if (!takenAt || !gzip) throw new Error(`Snapshot ${id} has an unexpected shape.`);
      const file = join(rawDir, `odds-by-tournaments-132-betano.pt-${fileStamp(takenAt)}.json`);
      if (existsSync(file)) { result.skipped.push(id); continue; }
      const text = gunzipSync(Buffer.from(gzip, 'base64')).toString('utf8');
      JSON.parse(text);   // a corrupt copy is never written
      // The ESPN injury report saved with the snapshot, as it was at that moment.
      const meta = await fetchImpl(`${BASE}/betanoSnapshots/${id}`, { headers });
      if (meta.ok) {
        const values = (await meta.json()).fields?.injuries?.arrayValue?.values;
        if (Array.isArray(values)) {
          const injuries = values.map(v => v.mapValue?.fields ?? {}).map(f => ({
            name: f.n?.stringValue ?? '', team: f.t?.stringValue ?? null, status: f.s?.stringValue ?? 'unknown' }));
          mkdirSync(injuryDir(rawDir), { recursive: true });
          writeFileSync(join(injuryDir(rawDir), `snapshot-injuries-${fileStamp(takenAt)}.json`), JSON.stringify(injuries));
        }
      }
      writeFileSync(file, text);
      result.saved.push(id);
      log(`Saved ${id} (taken ${takenAt}) -> ${file}`);
    }
  }
  log(`Snapshots: ${result.saved.length} saved, ${result.skipped.length} already here, ${result.missing.length} not taken (yet).`);
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({ options: { days: { type: 'string', default: '3' }, 'raw-dir': { type: 'string', default: 'data/raw/odds' } } });
  pullSnapshots({ days: Number(values.days), rawDir: values['raw-dir'] })
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
