// Copies the hockey odds data that the Firebase function stores (functions/hockey-odds.js)
// into the data repo, so the hockey run can match Betano prices to its forecasts.
// Read-only on Firestore. Writes raw/hockey/odds/:
//   setup.json            league IDs found and the full ice-hockey tournament list
//   markets.json          OddsPapi ice-hockey market catalogue (compact)
//   participants.json     OddsPapi team names by participant ID
//   snapshot-<day>.json.gz  the day's raw Betano reply (one per slate day, never rewritten)
//   closing/<fixtureId>.json.gz  Betano's price history for one finished game (NBA-65)
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const unzipB64 = (b64) => gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');

export async function copyHockeyOdds(store, dataDir, days, log = console.log) {
  // The REST client returns the raw document with the decoded fields in `.data`.
  const db = { get: async (p) => (await store.get(p))?.data ?? null };
  const dir = join(dataDir, 'raw', 'hockey', 'odds');
  mkdirSync(dir, { recursive: true });
  const setup = await db.get('_internal/hockeyOddsSetup');
  if (!setup) { log('Odds: no setup in Firestore yet.'); return { setup: false }; }
  writeFileSync(join(dir, 'setup.json'), JSON.stringify(setup, null, 1) + '\n');
  if (!existsSync(join(dir, 'markets.json'))) {
    const m = await db.get('_internal/hockeyMarkets');
    if (m?.gzip) writeFileSync(join(dir, 'markets.json'), JSON.stringify(JSON.parse(unzipB64(m.gzip)), null, 1) + '\n');
  }
  if (!existsSync(join(dir, 'participants.json'))) {
    const p = await db.get('_internal/hockeyParticipants');
    if (p?.gzip) writeFileSync(join(dir, 'participants.json'), JSON.stringify(JSON.parse(unzipB64(p.gzip))) + '\n');
  }
  let copied = 0;
  for (const day of days.flatMap((d) => [d, `${d}-B`])) {
    const f = join(dir, `snapshot-${day}.json.gz`);
    if (existsSync(f)) continue;
    const s = await db.get(`hockeyOddsSnapshots/${day}`);
    if (!s?.takenAt || !s.gzip) continue;
    writeFileSync(f, Buffer.from(s.gzip, 'base64'));
    writeFileSync(join(dir, `snapshot-${day}.meta.json`), JSON.stringify({ takenAt: s.takenAt, bookmaker: s.bookmaker, tournaments: s.tournaments, fixtures: s.fixtures }, null, 1) + '\n');
    copied++;
  }
  // Closing prices (NBA-65): Betano's price history per game, stored by the function the
  // morning after (free /v4/historical-odds). Each finished document is copied once.
  let closing = 0, closingFailed = 0;
  if (typeof store.listIds === 'function') {
    const cdir = join(dir, 'closing');
    mkdirSync(cdir, { recursive: true });
    try {
      for (const id of await store.listIds('hockeyClosing')) {
        if (!/^[\w-]+$/.test(id) || existsSync(join(cdir, `${id}.json.gz`)) || existsSync(join(cdir, `${id}.failed.json`))) continue;
        const c = await db.get(`hockeyClosing/${id}`);
        if (c?.stored && c.gzip) { writeFileSync(join(cdir, `${id}.json.gz`), Buffer.from(c.gzip, 'base64')); closing++; }
        else if (c && (c.attempts ?? 0) >= 2) { writeFileSync(join(cdir, `${id}.failed.json`), JSON.stringify({ slateDay: c.slateDay ?? null, error: c.error ?? null, attempts: c.attempts }) + '\n'); closingFailed++; }
      }
    } catch (e) { log(`Odds: closing prices not copied (${e.message}).`); }
  }
  log(`Odds: closing price histories copied ${closing}, failed for good ${closingFailed}.`);
  log(`Odds: setup ${setup.tournaments ? JSON.stringify(setup.tournaments) : 'pending'}, markets ${setup.marketsAt ? 'yes' : 'no'}, participants ${setup.participantsAt ? 'yes' : 'no'}, ${copied} new snapshot(s).`);
  return { setup: true, copied, closing, closingFailed };
}
