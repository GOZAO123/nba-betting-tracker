#!/usr/bin/env node
// NBA-72: DraftKings lines kept on ESPN's game summary ("pickcenter") for finished NCAA games,
// used as the market for the retrospective backtest (Betano/bwin.pt prices only exist going
// forward). One free ESPN request per game, saved per day under raw/ncaa/espn-lines/<date>.json;
// games already saved are skipped, so the workflow can be run again until every day is done.
// Stops after --max requests per run. No key, no bookmaker request.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const DATA = args.data || '.', MAX = Number(args.max || 3500);
const IN = path.join(DATA, 'raw/ncaa/espn'), OUT = path.join(DATA, 'raw/ncaa/espn-lines');
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const num = x => (x === undefined || x === null || x === '' || Number.isNaN(Number(x)) ? null : Number(x));
// Open/close from pointSpread / total / moneyline: { home|away|over|under: { open|close: { line, odds } } }
const oc = side => side ? { open: side.open ? { line: side.open.line ?? null, odds: side.open.odds ?? null } : null,
  close: side.close ? { line: side.close.line ?? null, odds: side.close.odds ?? null } : null } : null;

async function getJson(url) {
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url); if (r.ok) return await r.json(); if (r.status === 404) return null; } catch {}
    await sleep(1500 * (i + 1));
  }
  return undefined;   // failed: not saved, tried again next run
}

fs.mkdirSync(OUT, { recursive: true });
let requests = 0, saved = 0, noLines = 0, failed = 0;
const days = fs.readdirSync(IN).filter(f => f.endsWith('.json')).sort();
outer: for (const f of days) {
  const dayFile = JSON.parse(fs.readFileSync(path.join(IN, f), 'utf8'));
  const out = path.join(OUT, f);
  const have = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, 'utf8')) : { day: dayFile.day, games: {} };
  let changed = false;
  for (const g of dayFile.games.filter(x => x.final)) {
    if (have.games[g.id] !== undefined) continue;
    if (requests >= MAX) { if (changed) fs.writeFileSync(out, JSON.stringify(have)); break outer; }
    const j = await getJson(`${BASE}/summary?event=${g.id}`); requests++;
    await sleep(200);
    if (j === undefined) { failed++; continue; }
    const pc = (j?.pickcenter || []).find(p => /draftkings/i.test(p.provider?.name || '')) || (j?.pickcenter || [])[0];
    if (!pc) { have.games[g.id] = null; noLines++; changed = true; continue; }
    have.games[g.id] = {
      provider: pc.provider?.name ?? null, spread: num(pc.spread), total: num(pc.overUnder), details: pc.details ?? null,
      homeSpreadOdds: num(pc.homeTeamOdds?.spreadOdds), awaySpreadOdds: num(pc.awayTeamOdds?.spreadOdds),
      overOdds: num(pc.overOdds), underOdds: num(pc.underOdds),
      homeML: num(pc.homeTeamOdds?.moneyLine), awayML: num(pc.awayTeamOdds?.moneyLine),
      pointSpread: pc.pointSpread ? { home: oc(pc.pointSpread.home), away: oc(pc.pointSpread.away) } : null,
      totalLine: pc.total ? { over: oc(pc.total.over), under: oc(pc.total.under) } : null,
    };
    saved++; changed = true;
  }
  if (changed) fs.writeFileSync(out, JSON.stringify(have));
}
let todo = 0;
for (const f of days) {
  const finals = JSON.parse(fs.readFileSync(path.join(IN, f), 'utf8')).games.filter(x => x.final);
  const have = fs.existsSync(path.join(OUT, f)) ? JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')).games : {};
  todo += finals.filter(g => have[g.id] === undefined).length;
}
console.log(`ESPN lines: ${requests} requests, ${saved} games with lines, ${noLines} without, ${failed} failed, ${todo} games still to fetch.`);
