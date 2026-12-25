#!/usr/bin/env node
// NBA-72 step 1 (owner, 24 Dec 2026): NCAA men's basketball (Division I) results from ESPN's
// free public scoreboard, one request per day, saved compact under raw/ncaa/espn/<date>.json.
// Days already saved (and finished) are not fetched again. No key, no bookmaker request.
// Also writes tracking/ncaa/probe.md: games per season, finals, neutral sites, and whether ESPN
// carries a spread / total for past games (on the scoreboard and, for a few sample games, in
// the game summary's pickcenter), which decides where backtest prices can come from.
import fs from 'node:fs';
import path from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, x, i, all) => (x.startsWith('--') ? [...a, [x.slice(2), all[i + 1]]] : a), []));
const DATA = args.data || '.';
const OUT = path.join(DATA, 'raw/ncaa/espn');
const BASE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/mens-college-basketball';
const SEASONS = [
  { season: '2025-26', from: '2025-11-03', to: '2026-04-07' },
  { season: '2026-27', from: '2026-11-02', to: null },   // to yesterday
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const day = d => d.toISOString().slice(0, 10);

async function getJson(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: { 'user-agent': 'nba-betting-tracker research (personal, non-commercial)' } });
      if (r.ok) return await r.json();
      if (r.status === 404) return null;
    } catch {}
    await sleep(1500 * (i + 1));
  }
  throw new Error('ESPN request failed');
}

const num = x => (x === undefined || x === null || x === '' ? null : Number(x));
function compact(ev) {
  const c = ev.competitions?.[0] ?? {};
  const side = ha => {
    const t = (c.competitors || []).find(x => x.homeAway === ha) || {};
    return { id: t.team?.id ?? null, name: t.team?.displayName ?? null, abbr: t.team?.abbreviation ?? null,
      conf: t.team?.conferenceId ?? null, score: num(t.score), rank: t.curatedRank?.current ?? null };
  };
  const o = (c.odds || [])[0];
  return {
    id: ev.id, start: ev.date, state: c.status?.type?.state ?? null, final: !!c.status?.type?.completed,
    period: c.status?.period ?? null, neutral: !!c.neutralSite, conferenceGame: !!c.conferenceCompetition,
    venue: c.venue?.id ?? null, home: side('home'), away: side('away'),
    odds: o ? { provider: o.provider?.name ?? null, spread: num(o.spread), total: num(o.overUnder), details: o.details ?? null } : null,
  };
}

const today = new Date(); today.setUTCHours(0, 0, 0, 0);
fs.mkdirSync(OUT, { recursive: true });
const report = [];
let fetched = 0, oddsKeysSample = null;
for (const s of SEASONS) {
  const end = s.to ? new Date(s.to) : new Date(today.getTime() - 86400000);
  let games = 0, finals = 0, neutral = 0, withOdds = 0, days = 0;
  for (let d = new Date(s.from); d <= end; d = new Date(d.getTime() + 86400000)) {
    const key = day(d), file = path.join(OUT, `${key}.json`);
    let list = null;
    if (fs.existsSync(file)) {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (saved.complete) list = saved.games;
    }
    if (!list) {
      const j = await getJson(`${BASE}/scoreboard?dates=${key.replaceAll('-', '')}&groups=50&limit=500`);
      fetched++;
      const evs = j?.events || [];
      if (!oddsKeysSample) { const o = evs.find(e => e.competitions?.[0]?.odds)?.competitions[0].odds[0]; if (o) oddsKeysSample = Object.keys(o); }
      list = evs.map(compact);
      const complete = list.every(g => g.final || g.state === 'post') && key < day(new Date(today.getTime() - 86400000));
      fs.writeFileSync(file, JSON.stringify({ day: key, season: s.season, complete, games: list }));
      await sleep(350);
    }
    days++;
    for (const g of list) { games++; if (g.final) finals++; if (g.neutral) neutral++; if (g.odds && (g.odds.spread !== null || g.odds.total !== null)) withOdds++; }
  }
  report.push({ ...s, to: day(end), days, games, finals, neutral, withOdds });
}

// Pickcenter in the game summary: does ESPN keep a past spread/total per game? Three samples.
const samples = [];
for (const s of SEASONS.slice(0, 1)) {
  const f = path.join(OUT, '2026-02-07.json');
  if (!fs.existsSync(f)) continue;
  const g3 = JSON.parse(fs.readFileSync(f, 'utf8')).games.filter(g => g.final).slice(0, 3);
  for (const g of g3) {
    const j = await getJson(`${BASE}/summary?event=${g.id}`); fetched++;
    const pc = (j?.pickcenter || [])[0];
    samples.push({ id: g.id, game: `${g.away.name} @ ${g.home.name}`, pickcenter: pc ? { provider: pc.provider?.name ?? null, spread: num(pc.spread), total: num(pc.overUnder), keys: Object.keys(pc).slice(0, 20) } : null });
    await sleep(500);
  }
}

const md = [`# NCAA men's basketball: ESPN results probe (NBA-72)`, '', `Run ${new Date().toISOString()}, ${fetched} ESPN requests (free, no key).`, '',
  '| Season | From | To | Days | Games | Finals | Neutral site | Scoreboard spread/total |', '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |',
  ...report.map(r => `| ${r.season} | ${r.from} | ${r.to} | ${r.days} | ${r.games} | ${r.finals} | ${r.neutral} | ${r.withOdds} |`), '',
  `Scoreboard odds fields seen: ${oddsKeysSample ? oddsKeysSample.join(', ') : 'none'}`, '',
  '## Game summary pickcenter (3 sample games, 7 Feb 2026)', '',
  ...samples.map(x => `- ${x.game}: ${x.pickcenter ? `${x.pickcenter.provider} spread ${x.pickcenter.spread}, total ${x.pickcenter.total}` : 'no pickcenter'}`), ''];
fs.mkdirSync(path.join(DATA, 'tracking/ncaa'), { recursive: true });
fs.writeFileSync(path.join(DATA, 'tracking/ncaa/probe.md'), md.join('\n'));
fs.writeFileSync(path.join(DATA, 'tracking/ncaa/probe.json'), JSON.stringify({ report, oddsKeysSample, samples }, null, 1));
console.log(md.join('\n'));
