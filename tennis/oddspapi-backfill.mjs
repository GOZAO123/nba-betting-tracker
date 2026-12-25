#!/usr/bin/env node
// Tennis backtest (owner, 25 Dec 2026): Pinnacle and bet365 match-winner price histories for
// Challenger, WTA 125 and ITF singles, 1 Jan - 2 Jun 2026 (the span of the results archive).
//   1. Match lists: /v4/fixtures, sportId 12, 9-day windows: about 17 requests in all, each
//      COUNTED by OddsPapi (owner checked the usage meter: 104 -> 106 for two list calls).
//      Saved once under raw/tennis/oddspapi/fixtures/; never fetched again.
//   2. Price histories: /v4/historical-odds, one call per match, 5 s apart. The owner's
//      single-call test on 25 Dec 2026 left the usage meter unchanged (106 -> 106), so these are
//      treated as free; --max limits each run (the first run: 20, then check the meter).
//      Only market 121 (match winner) is kept, compact, under raw/tennis/oddspapi/odds/<month>.json.
// The key comes from the ODDSPAPI_API_KEY secret and is never printed or saved: URLs are not logged.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1] ?? true]] : a), []));
const DATA = args.data || '.', MAX = Number(args.max || 20), KEY = process.env.ODDSPAPI_API_KEY;
const FROM = '2026-01-01', TO = '2026-06-02';
const DIR = path.join(DATA, 'raw/tennis/oddspapi');
const LEVELS = new Set(['Challenger', 'WTA 125K', 'ITF Men', 'ITF Women']);
const sleep = ms => new Promise(r => setTimeout(r, ms));
if (!KEY) { console.log('No ODDSPAPI_API_KEY secret: nothing sent.'); process.exit(0); }

async function get(p, params, tries = 3) {
  const url = new URL(`https://api.oddspapi.io${p}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  url.searchParams.set('apiKey', KEY);
  for (let i = 0; i < tries; i++) {
    let r;
    try { r = await fetch(url, { headers: { Accept: 'application/json' } }); } catch { await sleep(5000); continue; }
    if (r.ok) return JSON.parse(await r.text());
    if (r.status === 404) return [];
    if (r.status === 429) { await sleep(10000); continue; }
    console.log(`${p}: HTTP ${r.status}`);   // status only, never the URL
    return null;
  }
  return null;
}

fs.mkdirSync(path.join(DIR, 'fixtures'), { recursive: true });
fs.mkdirSync(path.join(DIR, 'odds'), { recursive: true });
// 1. match lists
let listCalls = 0;
for (let d = new Date(FROM + 'T00:00:00Z'); d <= new Date(TO + 'T00:00:00Z'); d = new Date(d.getTime() + 9 * 86400000)) {
  const a = d.toISOString().slice(0, 10), end = new Date(Math.min(d.getTime() + 9 * 86400000 - 1000, Date.parse(TO + 'T23:59:59Z')));
  const file = path.join(DIR, 'fixtures', `${a}.json`);
  if (fs.existsSync(file)) continue;
  const j = await get('/v4/fixtures', { sportId: 12, from: `${a}T00:00:00Z`, to: end.toISOString().replace('.000', ''), language: 'en' }); listCalls++;
  if (j === null) { console.log(`Match list ${a} failed; stopping.`); process.exit(1); }
  const list = (Array.isArray(j) ? j : j.data ?? []).filter(f => LEVELS.has(f.categoryName) && f.statusId === 2
    && !/doubles/i.test(f.tournamentName ?? '') && !String(f.participant1Name).includes('/'))
    .map(f => ({ id: f.fixtureId, start: f.startTime, level: f.categoryName, t: f.tournamentName, p1: f.participant1Name, p2: f.participant2Name }));
  fs.writeFileSync(file, JSON.stringify({ from: a, all: (Array.isArray(j) ? j : j.data ?? []).length, matches: list }));
  console.log(`Match list ${a}: ${list.length} finished singles at the chosen levels`);
  await sleep(1000);
}
// 2. price histories, resumable
const all = fs.readdirSync(path.join(DIR, 'fixtures')).sort().flatMap(f => JSON.parse(fs.readFileSync(path.join(DIR, 'fixtures', f))).matches);
const byMonth = new Map();
const load = m => { if (!byMonth.has(m)) { const f = path.join(DIR, 'odds', `${m}.json`); byMonth.set(m, fs.existsSync(f) ? JSON.parse(fs.readFileSync(f)) : {}); } return byMonth.get(m); };
let todo = all.filter(x => !(x.id in load(x.start.slice(0, 7))));
// --spread: an even sample across dates and levels (to find where odds exist) instead of date order
if (args.spread) { const k = Math.max(1, Math.floor(todo.length / MAX)); const lv = [...LEVELS]; todo = lv.flatMap(l => todo.filter(x => x.level === l).filter((_, i, arr) => i % Math.max(1, Math.floor(arr.length / Math.ceil(MAX / lv.length))) === 0)).slice(0, MAX); }
let done = 0, withOdds = 0;
const keep = book => {
  const m = book?.markets?.['121'];
  if (!m) return null;
  const side = o => (m.outcomes?.[o]?.players?.['0'] ?? []).map(s => [s.createdAt, s.price, s.active ? 1 : 0]);
  return { p1: side('121'), p2: side('122') };
};
for (const x of todo.slice(0, MAX)) {
  const j = await get('/v4/historical-odds', { fixtureId: x.id, bookmakers: 'pinnacle,bet365' });
  if (j === null) { console.log('Price history failed; stopping (will resume next run).'); break; }
  const b = j?.bookmakers ?? {};
  const rec = { pinnacle: keep(b.pinnacle), bet365: keep(b.bet365) };
  load(x.start.slice(0, 7))[x.id] = rec;
  done++; if (rec.pinnacle || rec.bet365) withOdds++;
  if (done % 25 === 0) for (const [m, v] of byMonth) fs.writeFileSync(path.join(DIR, 'odds', `${m}.json`), JSON.stringify(v));
  await sleep(5000);
}
for (const [m, v] of byMonth) fs.writeFileSync(path.join(DIR, 'odds', `${m}.json`), JSON.stringify(v));
for (const l of LEVELS) for (const m of ['01','02','03','04','05']) { const g = all.filter(x => x.level === l && x.start.slice(5, 7) === m && load(x.start.slice(0, 7))[x.id] !== undefined); if (g.length) console.log(`  ${l} 2026-${m}: ${g.filter(x => { const r = load(x.start.slice(0, 7))[x.id]; return r.pinnacle || r.bet365; }).length} of ${g.length} fetched have odds`); }
const remaining = all.filter(x => !(x.id in load(x.start.slice(0, 7)))).length;
if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `remaining=${remaining}\n`);
console.log(`Match-list requests this run: ${listCalls} (counted). Matches listed: ${all.length}. Price histories this run: ${done} (${withOdds} with Pinnacle or bet365). Still to fetch: ${remaining}.`);
