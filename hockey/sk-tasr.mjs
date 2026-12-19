// Slovak Extraliga (Tipsport liga) results (Hockey Tracker, NBA-55).
//
// The league's own site (hockeyslovakia.sk) blocks automated requests (Cloudflare bot check)
// and the federation's data service needs a login, so results come from TASR, the Slovak
// news agency (teraz.sk). Its hockey reports print every game the same way:
//
//   HC Slovan Bratislava - Vlci Žilina 3:1 (0:0, 1:1, 2:0)
//   HK Nitra - HC Slovan Bratislava 5:4 pp a sn (0:1, 2:0, 2:3 - 0:0, 1:0)
//
// ("pp" = overtime, "sn" = shootout; the first three brackets are the periods.) We read only
// these result lines, for private tracking; nothing is republished. teraz.sk's robots.txt
// allows crawling. Requests are spaced out and every article is read once (cached).
//
// Official check: Slovan's and Poprad's club sites carry the federation's own data for their
// games. A TASR result that disagrees with them is not settled ('other'). A line that does not
// add up (periods vs final score vs pp/sn) is never settled either.
//
// Upcoming games come from the Betano snapshot (OddsPapi tournament 236), see daily-run.mjs.

import { curlText } from './sources.mjs';

const SITE = 'https://www.teraz.sk';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- teams ----------
// One canonical name per club; any spelling (sponsor names, bookmaker names) maps by city.
export const SK_TEAMS = Object.freeze([
  ['Slovan Bratislava', /slovan|bratislav/], ['Nitra', /\bnitra\b/], ['Zvolen', /zvolen/], ['Trenčín', /trencin/],
  ['Žilina', /zilin/], ['Banská Bystrica', /bystric/], ['Michalovce', /michalov/], ['Košice', /kosic/],
  ['Poprad', /poprad/], ['Spišská Nová Ves', /spisska|nova ves|\bsnv\b/], ['Prešov', /presov/], ['Liptovský Mikuláš', /mikulas/],
  ['Nové Zámky', /zamky/], ['Humenné', /humenn/], ['Skalica', /skalic/],
]);
const plain = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
/** Canonical club name, or null when the text names no club or more than one. */
export function skTeam(name) {
  const t = plain(name);
  const hits = SK_TEAMS.filter(([, re]) => re.test(t));
  return hits.length === 1 ? hits[0][0] : null;
}

// ---------- HTML to text ----------
const NAMED = {
  nbsp: ' ', amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', ndash: '–', mdash: '—', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…',
};
for (const [l, acc] of Object.entries({ a: 'áäâ', e: 'éě', i: 'í', o: 'óôö', u: 'úůü', y: 'ý' })) {
  const kinds = { 'á': 'acute', 'ä': 'uml', 'â': 'circ', 'é': 'acute', 'ě': 'caron', 'í': 'acute', 'ó': 'acute', 'ô': 'circ', 'ö': 'uml', 'ú': 'acute', 'ů': 'ring', 'ü': 'uml', 'ý': 'acute' };
  for (const ch of acc) { NAMED[l + kinds[ch]] = ch; NAMED[l.toUpperCase() + kinds[ch]] = ch.toUpperCase(); }
}
for (const ch of 'čďľňřšťž') { const b = ch.normalize('NFD')[0]; NAMED[b + 'caron'] = ch; NAMED[b.toUpperCase() + 'caron'] = ch.toUpperCase(); }
NAMED.lacute = 'ĺ'; NAMED.Lacute = 'Ĺ'; NAMED.racute = 'ŕ';
export function decodeEntities(s) {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => NAMED[n] ?? m);
}
export function articleText(html) {
  return decodeEntities(String(html)
    .replace(/\\r\\n|\\n|\\r/g, '\n')
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/h\d>|<\/li>/gi, '\n')
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ');
}

// ---------- result lines ----------
const LINE = /([^\n:]{3,80}?)\s+[-–]\s+([^\n]{3,80}?)\s+(\d{1,2}):(\d{1,2})((?:\s+(?:pp a sn|pp|sn|po predĺžení a (?:samostatných )?nájazdoch|po predĺžení|po (?:samostatných )?nájazdoch))?)\s*\(([^)\n]{5,80})\)/g;

/** Every Slovak league result line in a TASR article. Contradictory lines get decidedIn = null. */
export function parseTasrResults(html) {
  const text = articleText(html);
  const out = new Map();
  for (const m of text.matchAll(LINE)) {
    const home = skTeam(m[1].split(/[:.]\s/).pop()), away = skTeam(m[2]);
    if (!home || !away || home === away) continue;
    const hg = Number(m[3]), ag = Number(m[4]);
    const extra = plain(m[5]).trim();
    const so = /sn|najazd/.test(extra), ot = !so && /pp|predlz/.test(extra);
    const [regPart] = m[6].split(/\s[-–]\s/);
    const periods = [...regPart.matchAll(/(\d+):(\d+)/g)].map((p) => [Number(p[1]), Number(p[2])]);
    let regHome = null, regAway = null, decidedIn = null;
    if (periods.length === 3) {
      const rh = periods.reduce((s, p) => s + p[0], 0), ra = periods.reduce((s, p) => s + p[1], 0);
      if (!ot && !so && rh === hg && ra === ag && hg !== ag) { regHome = rh; regAway = ra; decidedIn = 'REG'; }
      else if ((ot || so) && rh === ra && Math.abs(hg - ag) === 1 && Math.min(hg, ag) === rh) { regHome = rh; regAway = ra; decidedIn = so ? 'SO' : 'OT'; }
    }
    out.set(`${home}|${away}|${hg}:${ag}`, { home, away, homeGoals: hg, awayGoals: ag, regHome, regAway, decidedIn });
  }
  return [...out.values()];
}

export function articlePublished(html) {
  const m = String(html).match(/property="article:published_time" content="([^"]+)"/) ?? String(html).match(/dateTime="([^"]+)"/);
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isFinite(t) ? t : null;
}

// ---------- crawling ----------
// Hockey section listing, newest first, ~40 articles a page.
export function parseListing(html) {
  const items = new Map();
  for (const m of String(html).matchAll(/href="(\/[a-z0-9-]+\/([a-z0-9-]+)\/(\d{6,8})-clanok\.html)/g)) {
    if (!items.has(m[3])) items.set(m[3], { id: m[3], path: m[1], slug: m[2] });
  }
  const times = [...String(html).matchAll(/dateTime="([^"]+)"/g)].map((m) => Date.parse(m[1])).filter(Number.isFinite);
  return { items: [...items.values()], oldest: times.length ? Math.min(...times) : null };
}
// Slugs of possible Slovak league reports (club cities, round summaries, "hokej-tl-...").
const CANDIDATE = /(^|-)(tl|kolo|kole|kola|suhrn|tipsport|extralig|slovan|bratislav|nitr|zvolen|trencin|trencan|zilin|vlci|bystric|barani|michalov|kosic|poprad|spis|presov|mikulas|liptov)/;
export const isCandidate = (slug) => CANDIDATE.test(slug);

/**
 * Updates the TASR cache: new articles from the newest listing pages, plus (while `backfillTo`
 * is not reached) older pages, resumable across runs. Returns the cache.
 * cache = { seen: {id: 1}, results: [...], backfillPage, backfillDone }
 */
export async function updateTasr(cache, { now = Date.now(), backfillTo, budgetMs = 15 * 60_000, getText = curlText, delayMs = 700, log = () => {}, save = () => {} } = {}) {
  const c = { seen: {}, results: [], backfillPage: 1, backfillDone: false, ...cache };
  const t0 = Date.now();
  const readArticle = async (it) => {
    c.seen[it.id] = 1;
    if (!isCandidate(it.slug)) return;
    try {
      const html = await getText(SITE + it.path);
      const published = articlePublished(html);
      for (const r of parseTasrResults(html)) c.results.push({ ...r, articleId: it.id, published });
    } catch (e) { delete c.seen[it.id]; log(`SK: article ${it.id} not read (${e.message})`); }
    await sleep(delayMs);
  };
  // Newest pages until a page has nothing new (at most 5).
  for (let p = 1; p <= 5; p++) {
    const { items } = parseListing(await getText(`${SITE}/hokej${p > 1 ? `?p=${p}` : ''}`));
    const fresh = items.filter((it) => !c.seen[it.id]);
    for (const it of fresh) await readArticle(it);
    await sleep(delayMs);
    if (!fresh.length) break;
  }
  // Back-fill older pages, resumable.
  while (!c.backfillDone && Date.now() - t0 < budgetMs) {
    const { items, oldest } = parseListing(await getText(`${SITE}/hokej?p=${c.backfillPage}`));
    for (const it of items) if (!c.seen[it.id]) await readArticle(it);
    if (!items.length || (oldest && oldest < backfillTo) || c.backfillPage >= 400) c.backfillDone = true;
    else c.backfillPage++;
    if (c.backfillPage % 5 === 0 || c.backfillDone) save(c);
    await sleep(delayMs);
  }
  log(`SK: TASR cache ${Object.keys(c.seen).length} articles, ${c.results.length} result lines${c.backfillDone ? '' : `, back-fill at page ${c.backfillPage}`}`);
  return c;
}

/**
 * One game per result: lines for the same pairing published within 2 days are the same game.
 * If two reports disagree, the game is kept but marked contradictory (never settled).
 */
export function tasrGames(results) {
  const sorted = [...results].filter((r) => r.published).sort((a, b) => a.published - b.published);
  const games = [];
  for (const r of sorted) {
    const same = games.find((g) => g.home === r.home && g.away === r.away && r.published - g.lastSeen < 2 * 86_400_000);
    if (!same) { games.push({ ...r, firstSeen: r.published, lastSeen: r.published }); continue; }
    same.lastSeen = r.published;
    if (same.homeGoals !== r.homeGoals || same.awayGoals !== r.awayGoals || same.decidedIn !== r.decidedIn) same.conflict = true;
  }
  return games;
}

// ---------- official club pages (Slovan, Poprad) ----------
export const OFFICIAL_PAGES = Object.freeze([
  'https://www.hcslovan.sk/sk/stats/results/1197',
  'https://hkpoprad.sk/prehlad-zapasov',
]);
const MONTHS_SK = { januar: 1, februar: 2, marec: 3, april: 4, maj: 5, jun: 6, jul: 7, august: 8, september: 9, oktober: 10, november: 11, december: 12 };

/** Finished games with final scores from either club page layout: [{home, away, hg, ag, date}]. */
export function parseOfficial(html) {
  const out = [];
  const s = decodeEntities(String(html));
  // hcslovan.sk (federation platform): rows with two team names, "matchresult" spans and dd.mm.yyyy.
  for (const row of s.split(/<tr class="fn-tap-row/).slice(1)) {
    const names = [...row.matchAll(/<span class="hidden-xs">\s*<img[^>]*alt="([^"]+)"/g)].map((m) => m[1]);
    const score = row.match(/<span class="matchresult">(\d+)<\/span>\s*<span class="nopadding">-<\/span>\s*<span class="matchresult">(\d+)<\/span>/);
    const date = row.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    if (names.length >= 2 && score && date) out.push({ home: skTeam(names[0]), away: skTeam(names[1]), hg: +score[1], ag: +score[2], date: `${date[3]}-${date[2]}-${date[1]}` });
  }
  // hkpoprad.sk (federation plugin): match boxes with date badge, title "A VS. B" and two score numbers.
  for (const box of s.split(/<div class="szlh-match-box"/).slice(1)) {
    const title = box.match(/szlh-box-teams-title">([^<]+)</)?.[1];
    const nums = [...box.matchAll(/szlh-box-score-num">(\d+)</g)].map((m) => +m[1]);
    const day = box.match(/szlh-date-day">(\d+)</)?.[1];
    const my = box.match(/szlh-date-month">([^<]+)</)?.[1];
    if (!title || nums.length !== 2 || !day || !my) continue;
    const [mon, yr] = plain(my).trim().split(/\s+/);
    if (!MONTHS_SK[mon] || !/^\d{4}$/.test(yr)) continue;
    const [h, a] = title.split(/\s+VS\.\s+/);
    out.push({ home: skTeam(h), away: skTeam(a), hg: nums[0], ag: nums[1], date: `${yr}-${String(MONTHS_SK[mon]).padStart(2, '0')}-${day.padStart(2, '0')}` });
  }
  return out.filter((g) => g.home && g.away);
}

/** Marks TASR games that the official club pages contradict. Returns how many were checked / disagreed. */
export function checkOfficial(games, official) {
  let checked = 0, disagree = 0;
  for (const g of games) {
    const o = official.find((x) => x.home === g.home && x.away === g.away
      && Math.abs(Date.parse(x.date) - g.firstSeen) < 2.5 * 86_400_000);
    if (!o) continue;
    checked++;
    if (o.hg !== g.homeGoals || o.ag !== g.awayGoals) { g.conflict = true; g.officialMismatch = `${o.hg}:${o.ag}`; disagree++; }
  }
  return { checked, disagree };
}

// ---------- regular season only ----------
// Pre-season friendlies (August) and play-off series (same pairing every other day) are left out,
// as for the other leagues. Dates: first report of the game (Lisbon is at most 2 h off).
export const SK_REGULAR = Object.freeze([['2025-09-10', '2026-03-09'], ['2026-09-13', '2027-03-10']]);
const seasonOf = (ms) => SK_REGULAR.findIndex(([a, b]) => ms >= Date.parse(`${a}T00:00:00Z`) && ms < Date.parse(`${b}T23:59:59Z`));
export const inSkRegular = (ms) => seasonOf(ms) >= 0;
/** Regular-season games between league clubs (a club with fewer than 10 games that season is a lower-league side). */
export function skLeagueGames(games) {
  const reg = games.filter((g) => inSkRegular(g.firstSeen));
  const count = new Map();
  for (const g of reg) for (const t of [g.home, g.away]) { const k = `${seasonOf(g.firstSeen)}|${t}`; count.set(k, (count.get(k) ?? 0) + 1); }
  return reg.filter((g) => [g.home, g.away].every((t) => (count.get(`${seasonOf(g.firstSeen)}|${t}`) ?? 0) >= 10));
}

// ---------- games for the daily run ----------
const DAY = 86_400_000;
const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Joins TASR results with Betano fixtures (the schedule). A fixture gets its result from the
 * TASR game with the same two clubs first reported within 3 days after the start; that game then
 * carries the fixture's id (SK-<fixtureId>), so frozen forecasts settle. Unmatched TASR games
 * (older seasons, games Betano did not list) are kept for training only.
 */
export function skGames(tasr, fixtures, now) {
  const pool = tasr.map((g) => ({ ...g }));
  const out = [];
  for (const x of fixtures) {
    const home = skTeam(x.home), away = skTeam(x.away);
    if (!home || !away || home === away) continue;
    const i = pool.findIndex((g) => g.home === home && g.away === away && g.firstSeen >= x.startMs - 3_600_000 && g.firstSeen - x.startMs < 3 * DAY);
    const base = { league: 'SK', id: `SK-${x.fixtureId}`, startMs: x.startMs, startTimeKnown: true, home, away, homeName: x.home, awayName: x.away };
    if (i >= 0) { out.push(toGame(pool[i], base)); pool.splice(i, 1); }
    else out.push({ ...base, homeGoals: null, awayGoals: null, regHome: null, regAway: null, decidedIn: null, status: x.startMs > now ? 'scheduled' : 'live' });
  }
  for (const g of pool) {
    out.push(toGame(g, { league: 'SK', id: `SK-T-${isoDay(g.firstSeen)}-${plain(g.home).replace(/\W+/g, '')}-${plain(g.away).replace(/\W+/g, '')}`,
      startMs: g.firstSeen - 3 * 3_600_000, startTimeKnown: false, home: g.home, away: g.away }));
  }
  return out;
}
function toGame(g, base) {
  const ok = !g.conflict && g.decidedIn;
  return { ...base, homeGoals: g.homeGoals, awayGoals: g.awayGoals,
    regHome: ok ? g.regHome : null, regAway: ok ? g.regAway : null, decidedIn: ok ? g.decidedIn : null,
    status: ok ? 'final' : 'other', source: 'TASR', ...(g.officialMismatch ? { officialMismatch: g.officialMismatch } : {}) };
}
