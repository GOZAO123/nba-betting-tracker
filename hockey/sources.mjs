// Free hockey game sources (Hockey Tracker, NBA-51/52/54). Read-only, no keys.
//
// Every parser returns the same record:
//   { league, id, startMs, home, away, homeGoals, awayGoals, decidedIn, status }
// decidedIn: 'REG' | 'OT' | 'SO' | null (unknown or not finished)
// status:    'final' | 'scheduled' | 'live' | 'other'
//
// NHL:   api-web.nhle.com (undocumented NHL.com service). /v1/schedule/<date> gives a
//        whole week with scores and how each game ended.
// Liiga: liiga.fi/api/v2/games (undocumented liiga.fi service), one call per season.

import { execFile } from 'node:child_process';

const UA = 'Mozilla/5.0 (personal research; low volume)';

/** Plain curl download (some sites refuse Node's own HTTP client but serve curl). */
export function curlText(url, { timeoutS = 30 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-sS', '-L', '--compressed', '-m', String(timeoutS), '-A', UA, '-w', '\n%{http_code}', url],
      { maxBuffer: 20 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(new Error(`curl failed for ${url}`));
        const cut = stdout.lastIndexOf('\n');
        const code = Number(stdout.slice(cut + 1));
        if (code !== 200) return reject(new Error(`HTTP ${code} for ${url}`));
        resolve(stdout.slice(0, cut));
      });
  });
}

export async function getJson(url, { fetchImpl = fetch, retries = 2 } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      const r = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
      if (r.ok) return await r.json();
      last = new Error(`HTTP ${r.status} for ${url}`);
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { last = e; }
    await new Promise((res) => setTimeout(res, 1500 * (i + 1)));
  }
  throw last;
}

// ---------- NHL ----------

const NHL_PERIOD = { REG: 'REG', OT: 'OT', SO: 'SO' };

export function parseNhlGame(g) {
  if (![2, 3].includes(g.gameType)) return null; // regular season and playoffs only
  const state = g.gameState;
  const status = state === 'OFF' || state === 'FINAL' ? 'final'
    : state === 'FUT' || state === 'PRE' ? 'scheduled'
    : state === 'LIVE' || state === 'CRIT' ? 'live' : 'other';
  const finished = status === 'final';
  return {
    league: 'NHL',
    id: `NHL-${g.id}`,
    startMs: Date.parse(g.startTimeUTC),
    home: g.homeTeam?.abbrev,
    away: g.awayTeam?.abbrev,
    homeName: [g.homeTeam?.placeName?.default, g.homeTeam?.commonName?.default ?? g.homeTeam?.name?.default].filter(Boolean).join(' ') || null,
    awayName: [g.awayTeam?.placeName?.default, g.awayTeam?.commonName?.default ?? g.awayTeam?.name?.default].filter(Boolean).join(' ') || null,
    homeGoals: finished ? g.homeTeam?.score ?? null : null,
    awayGoals: finished ? g.awayTeam?.score ?? null : null,
    decidedIn: finished ? NHL_PERIOD[g.gameOutcome?.lastPeriodType] ?? null : null,
    status: g.gameScheduleState && g.gameScheduleState !== 'OK' ? 'other' : status,
  };
}

/** All NHL games from `fromDate` (YYYY-MM-DD) up to `toDate`, a week per request. */
export async function fetchNhlRange(fromDate, toDate, opts = {}) {
  const out = new Map();
  let date = fromDate;
  for (let guard = 0; guard < 80 && date && date <= toDate; guard++) {
    const d = await getJson(`https://api-web.nhle.com/v1/schedule/${date}`, opts);
    for (const day of d.gameWeek ?? []) for (const g of day.games ?? []) {
      const p = parseNhlGame(g);
      if (p) out.set(p.id, p);
    }
    if (!d.nextStartDate || d.nextStartDate <= date) break;
    date = d.nextStartDate;
    await new Promise((res) => setTimeout(res, 400));
  }
  return [...out.values()];
}

// ---------- Liiga ----------

const LIIGA_END = {
  ENDED_DURING_REGULAR_GAME_TIME: 'REG',
  ENDED_DURING_EXTENDED_GAME_TIME: 'OT',
  ENDED_DURING_WINNING_SHOT_COMPETITION: 'SO',
};

export function parseLiigaGame(g, tournament = 'runkosarja') {
  const status = g.ended ? 'final' : g.started ? 'live' : 'scheduled';
  const finished = status === 'final';
  return {
    league: 'Liiga',
    id: `Liiga-${g.season}-${tournament}-${g.id}`,
    startMs: Date.parse(g.start),
    home: g.homeTeam?.teamName,
    away: g.awayTeam?.teamName,
    homeGoals: finished ? g.homeTeam?.goals ?? null : null,
    awayGoals: finished ? g.awayTeam?.goals ?? null : null,
    decidedIn: finished ? LIIGA_END[g.finishedType] ?? null : null,
    status,
  };
}

/** season = the year the season ends (2027 = 2026-27). */
export async function fetchLiigaSeason(season, tournament = 'runkosarja', opts = {}) {
  const d = await getJson(`https://liiga.fi/api/v2/games?tournament=${tournament}&season=${season}`, opts);
  return (Array.isArray(d) ? d : []).map((g) => parseLiigaGame(g, tournament)).filter((g) => g.home && g.away);
}

// ---------- DEL (Germany) ----------
// penny-del.org has no public JSON; each team's season page (/teams/<slug>/spielplan)
// lists every game of that team: date (+ time when not yet played), home and away
// team, final score and "(OT)" / "(SO)". One page per team, 14 requests a run.

const decodeHtml = (s) => s.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/&quot;/g, '"');
const stripTags = (s) => decodeHtml(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

/** Berlin wall-clock time -> UTC ms (CET/CEST by the EU rule: last Sunday of March/October, 01:00 UTC). */
export function berlinToUtcMs(y, mo, d, h, mi) {
  const lastSunday = (month) => { const t = new Date(Date.UTC(y, month, 31)); while (t.getUTCMonth() !== month) t.setUTCDate(t.getUTCDate() - 1); t.setUTCDate(t.getUTCDate() - t.getUTCDay()); return t; };
  const guess = Date.UTC(y, mo - 1, d, h - 1, mi); // CET first
  const dstStart = lastSunday(2).getTime() + 3_600_000; // 01:00 UTC
  const dstEnd = lastSunday(9).getTime() + 3_600_000;
  return guess >= dstStart && guess < dstEnd ? guess - 3_600_000 : guess;
}

export function delTeamSlugs(html) {
  return [...new Set([...html.matchAll(/href="\/teams\/([a-z0-9-]+)\/(?:uebersicht|spielplan)"/g)].map((m) => m[1]))].sort();
}

export function parseDelTeamPage(html) {
  const out = [];
  for (const m of html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const row = m[1];
    const dateCell = row.match(/<td class="team-result__date"[^>]*>([\s\S]*?)<\/td>/);
    if (!dateCell) continue;
    const dt = stripTags(dateCell[1]).match(/(\d{2})\.(\d{2})\.(\d{4})(?:\s+(\d{2}):(\d{2}))?/);
    if (!dt) continue;
    const names = [...row.matchAll(/<h6 class="team-meta__name[^"]*">([\s\S]*?)<\/h6>/g)].map((x) => stripTags(x[1]));
    if (names.length < 2) continue;
    const scores = [...row.matchAll(/<span class="team-result__score[^"]*">\s*(\d+)\s*<\/span>/g)].map((x) => Number(x[1]));
    const vsText = stripTags(row.match(/<td class="team-result__vs"[^>]*>([\s\S]*?)<\/td>/)?.[1] ?? '');
    const tag = vsText.match(/\((OT|SO)\)/)?.[1];
    const [, dd, mm, yyyy, hh, mi] = dt;
    const hasTime = hh !== undefined;
    const startMs = berlinToUtcMs(+yyyy, +mm, +dd, hasTime ? +hh : 19, hasTime ? +mi : 30);
    const finished = scores.length === 2;
    out.push({
      league: 'DEL',
      id: `DEL-${yyyy}${mm}${dd}-${names[0]}-${names[1]}`,
      startMs,
      startTimeKnown: hasTime,
      home: names[0],
      away: names[1],
      homeGoals: finished ? scores[0] : null,
      awayGoals: finished ? scores[1] : null,
      decidedIn: finished ? (tag ?? 'REG') : null,
      status: finished ? 'final' : 'scheduled',
    });
  }
  return out;
}

async function getText(url, { fetchImpl = fetch } = {}) {
  const r = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'text/html' } });
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
  return r.text();
}

export async function fetchDelSeason(opts = {}) {
  const slugs = delTeamSlugs(await getText('https://www.penny-del.org/spiele', opts));
  const games = new Map();
  for (const slug of slugs) {
    for (const g of parseDelTeamPage(await getText(`https://www.penny-del.org/teams/${slug}/spielplan`, opts))) {
      const prev = games.get(g.id);
      if (!prev || (g.startTimeKnown && !prev.startTimeKnown)) games.set(g.id, g);
    }
    await new Promise((res) => setTimeout(res, 800));
  }
  return [...games.values()];
}

// ---------- Czech Extraliga (hokej.cz) ----------
// hokej.cz has no public JSON; its match list filtered by team shows that team's whole season
// (14 pages a run). Each finished game lists the score of every period ("1:0, 2:1, 0:0 - 1:0"),
// so regulation goals are the sum of the first three periods, exactly.
export const CZ_TEAMS_2026 = ['1721', '18', '89', '5', '12', '22', '11', '24', '8', '917', '823', '7', '1711', '828'];

export function parseCzPage(html) {
  const out = [];
  for (const m of html.matchAll(/<div class="match-infoContainer">([\s\S]*?)<\/div>\s*<div class="match-tabsContainer">/g)) {
    const block = m[1];
    const id = block.match(/href="\/zapas\/(\d+)"/)?.[1];
    const names = [...block.matchAll(/<h3 class="shortName">([^<]+)<\/h3>/g)].map((x) => decodeHtml(x[1]).trim());
    const dt = block.match(/(\d{1,2})\. (\d{1,2})\. (\d{4}) • (\d{2}):(\d{2})/);
    if (!id || names.length < 2 || !dt) continue;
    const future = /match-score future-match/.test(block);
    const scores = [...block.matchAll(/<div class="match-score">\s*(\d+)\s*<\/div>/g)].map((x) => Number(x[1]));
    const periodsText = [...block.matchAll(/<p class="match-date__result">\s*([^<]*?)\s*<\/p>/g)].map((x) => x[1]).find((t) => /\d+:\d+/.test(t)) ?? '';
    const [regText, extraText] = periodsText.split(' - ');
    const periods = (regText ?? '').split(',').map((p) => p.trim().match(/^(\d+):(\d+)$/)).filter(Boolean).map((p) => [Number(p[1]), Number(p[2])]);
    const label = [...block.matchAll(/<p class="match-date__result">\s*([^<]*?)\s*<\/p>/g)].map((x) => x[1]).join(' ');
    const finished = !future && scores.length === 2 && /Konec|Po prodlou|nájezd/i.test(label);
    let regHome = null, regAway = null, decidedIn = null;
    if (finished && periods.length === 3) {
      regHome = periods.reduce((s, p) => s + p[0], 0);
      regAway = periods.reduce((s, p) => s + p[1], 0);
      decidedIn = regHome !== regAway ? 'REG' : /nájezd/i.test(label) ? 'SO' : 'OT';
    }
    const [, d, mo, y, h, mi] = dt;
    out.push({
      league: 'CZ', id: `CZ-${id}`, startMs: berlinToUtcMs(+y, +mo, +d, +h, +mi), startTimeKnown: true,
      home: names[0], away: names[1],
      homeGoals: finished ? scores[0] : null, awayGoals: finished ? scores[1] : null,
      regHome, regAway, decidedIn: finished ? decidedIn : null,
      status: finished ? (decidedIn ? 'final' : 'other') : future ? 'scheduled' : 'live',
    });
  }
  return out;
}

/** season = the year the season starts (2026 = 2026-27). competition 7562 = Tipsport extraliga 2026-27; 0 = all. */
export async function fetchCzSeason(season, { competition = season === 2026 ? 7562 : 0, teams = CZ_TEAMS_2026, ...opts } = {}) {
  const games = new Map();
  for (const t of teams) {
    const url = `https://www.hokej.cz/tipsport-extraliga/zapasy?matchList-filter-season=${season}&matchList-filter-competition=${competition}&matchList-filter-team=${t}`;
    for (const g of parseCzPage(opts.fetchImpl ? await getText(url, opts) : await curlText(url))) games.set(g.id, g);
    await new Promise((res) => setTimeout(res, 800));
  }
  // Other competitions (e.g. Champions League) are dropped: both teams must be league teams.
  const all = [...games.values()];
  const count = new Map();
  for (const g of all) for (const t of [g.home, g.away]) count.set(t, (count.get(t) ?? 0) + 1);
  return all.filter((g) => (count.get(g.home) ?? 0) >= 20 && (count.get(g.away) ?? 0) >= 20);
}
