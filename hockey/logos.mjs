// Team logos for the Hockey tab (owner, 20 Dec 2026).
// NHL, SHL and NLA: taken from the schedules the hockey run already downloads (no extra requests).
// The other leagues: api-sports team lists (free plan: seasons 2022-2024 only), matched by name to
// the names our league sources use; teams that were not in the league in 2024 get one name search.
// Only links are stored (tracking/hockey/team-logos.json); the images stay on their own servers.
import { logoUrl } from './sources.mjs';

export const APISPORTS_LEAGUES = Object.freeze({ CZ: 10, SK: 91, DEL: 19, Liiga: 16, ICEHL: 70, DK: 12 });
export const APISPORTS_SEASON = 2024;            // the newest season the free plan allows
export const SOURCE_LEAGUES = Object.freeze(['NHL', 'SHL', 'NLA']);   // logos come with the schedule

// Our name -> api-sports name, where the two spell a team too differently to match automatically.
export const ALIASES = Object.freeze({
  CZ: { 'Hr. Králové': 'Hradec Kralove', 'Ml. Boleslav': 'Mlada Boleslav', 'Č. Budějovice': 'Ceske Budejovice', 'Kometa': 'Brno', 'Sparta': 'Sparta Prague' },
  SK: { 'Slovan Bratislava': 'Slovan Bratislava', 'Banská Bystrica': 'Banska Bystrica' },
  DEL: { 'Löwen Frankfurt': 'Frankfurt', 'EHC Red Bull München': 'Munchen', 'Kölner Haie': 'Koln', 'Nürnberg Ice Tigers': 'Nurnberg' },
  ICEHL: { 'EC-KAC': 'Klagenfurt', 'EC iDM Wärmepumpen VSV': 'Villacher', 'FTC-Telekom': ['Ferencvaros', 'FTC', 'Budapest'], 'Hydro Fehervar AV 19': 'Fehervar', 'HCB Südtirol Alperia': 'Bolzano',
    'HC Falkensteiner Pustertal': ['Pustertal', 'Val Pusteria', 'Brunico', 'Bruneck'], 'HC TIWAG Innsbruck - Die Haie': 'Innsbruck', 'Moser Medical Graz99ers': 'Graz', 'Steinbach Black Wings Linz': 'Linz',
    'Pioneers Vorarlberg': 'Vorarlberg', 'Olimpija Ljubljana': 'Ljubljana', 'Milano HC': 'Milano' },
  DK: { 'Sønderjyske Ishockey': 'Sonderjyske', 'Rungsted Seier Capital': 'Rungsted', 'Rødovre Mighty Bulls': 'Rodovre' },
  Liiga: { 'Sport': 'Vaasan Sport', 'K-Espoo': 'Espoo', 'HIFK': ['HIFK', 'IFK Helsinki', 'Helsinki'], 'HPK': ['HPK', 'Hameenlinna'] }
});

// Bump when the matching changes: saved api-sports matches are checked again and unmatched
// teams are retried at once instead of after a week.
export const MATCH_VERSION = 3;

// Youth, women's and reserve sides share the club's name but not its logo: never match them.
export const NOT_FIRST_TEAM = /\b(u ?\d{2}|junior|juniors|jr|women|woman|damen|naiset|dam|ii|b|academy|akademie)\b/i;
export const firstTeam = name => !NOT_FIRST_TEAM.test(norm(name).replace(/\./g, ' '));

// Words that say nothing about which club it is.
const FILLER = new Set(['hc', 'ec', 'hk', 'ehc', 'erc', 'ik', 'if', 'sk', 'bk', 'ehf', 'ice', 'hockey', 'ishockey', 'club', 'the', 'die', 'de']);
export function norm(name) {
  return String(name ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/ø/gi, 'o').replace(/æ/gi, 'ae').replace(/ß/g, 'ss')
    .toLowerCase().replace(/[^a-z0-9.]+/g, ' ').trim();
}
const tokens = name => norm(name).split(' ').filter(t => t && !FILLER.has(t.replace(/\.$/, '')));

// How well our name fits a candidate: each of our words must start one of its words
// ("hr." matches "hradec"). Returns the share of our words found, 0..1.
export function fit(ours, candidate) {
  const mine = tokens(ours), theirs = tokens(candidate);
  if (!mine.length || !theirs.length) return 0;
  let hit = 0;
  for (const t of mine) {
    const stem = t.replace(/\.$/, '');
    if (theirs.some(c => (t.endsWith('.') ? c.startsWith(stem) : c === stem || (stem.length >= 4 && c.startsWith(stem)) || (c.length >= 4 && stem.startsWith(c))))) hit++;
  }
  return hit / mine.length;
}

/** Best api-sports team for one of our names, or null when it is unclear (two equally good). */
const aliasesOf = (league, ours) => { const a = ALIASES[league]?.[ours]; return a === undefined ? [ours] : Array.isArray(a) ? a : [a]; };

export function matchTeam(league, ours, candidates) {
  for (const target of aliasesOf(league, ours)) {
    const hit = matchOne(target, candidates);
    if (hit) return hit;
  }
  return null;
}

function matchOne(target, candidates) {
  const scored = candidates.filter(c => firstTeam(c.name))
    .map(c => ({ c, s: Math.max(fit(target, c.name), fit(c.name, target) * 0.9) + (norm(c.name) === norm(target) ? 0.5 : 0) }))
    .filter(x => x.s >= 0.5).sort((a, b) => b.s - a.s || a.c.name.length - b.c.name.length);
  if (!scored.length) return null;
  // Two equally good names that are not the same club: no guess.
  if (scored.length > 1 && scored[1].s === scored[0].s && norm(scored[1].c.name) !== norm(scored[0].c.name) && scored[1].c.name.length === scored[0].c.name.length) return null;
  return scored[0].c;
}

/** Logos found in the downloaded schedules (NHL, SHL): { "NHL|BOS": url }. */
export function sourceLogos(games) {
  const out = {};
  for (const g of games) {
    if (g.homeLogo && logoUrl(g.homeLogo)) out[`${g.league}|${g.home}`] = g.homeLogo;
    if (g.awayLogo && logoUrl(g.awayLogo)) out[`${g.league}|${g.away}`] = g.awayLogo;
  }
  return out;
}

/**
 * Fill the logo list for every team we play, with as few requests as possible.
 * existing: { "CZ|Kometa": { url, id, name } }; teamsByLeague: { CZ: ["Kometa", ...] }.
 * api(path) -> parsed JSON. Returns { logos, missing, requests }.
 */
export async function fillLogos({ existing = {}, teamsByLeague, api, maxRequests = 25, log = () => {} }) {
  const logos = { ...existing };
  let requests = 0;
  const missing = [];
  const lists = new Map();
  for (const [league, teams] of Object.entries(teamsByLeague)) {
    const id = APISPORTS_LEAGUES[league];
    if (!id) continue;
    const todo = teams.filter(t => !logos[`${league}|${t}`]);
    if (!todo.length) continue;
    if (!lists.has(league)) {
      if (requests >= maxRequests) { missing.push(...todo.map(t => `${league}|${t}`)); continue; }
      const res = await api(`/teams?league=${id}&season=${APISPORTS_SEASON}`); requests++;
      lists.set(league, (res?.response ?? []).map(t => ({ id: t.id, name: t.name, logo: logoUrl(t.logo) })).filter(t => t.logo));
      log(`${league}: ${lists.get(league).length} api-sports teams (${APISPORTS_SEASON}).`);
    }
    for (const team of todo) {
      let hit = matchTeam(league, team, lists.get(league));
      if (!hit && requests < maxRequests) {
        // Not in the league in 2024 (promoted, renamed): a name search per alternative name (max 3).
        const terms = [...new Set(aliasesOf(league, team).map(a => norm(a).replace(/\./g, '').split(' ').filter(t => t.length >= 3 && !FILLER.has(t)).sort((a, b) => b.length - a.length)[0]).filter(Boolean))].slice(0, 3);
        for (const term of terms) {
          if (hit || requests >= maxRequests) break;
          const res = await api(`/teams?search=${encodeURIComponent(term)}`); requests++;
          const found = (res?.response ?? []).map(t => ({ id: t.id, name: t.name, logo: logoUrl(t.logo), national: t.national })).filter(t => t.logo && !t.national);
          hit = matchTeam(league, team, found);
          if (!hit) log(`${league}|${team}: api-sports offered ${found.slice(0, 8).map(t => `"${t.name}"`).join(', ') || 'nothing'} for "${term}".`);
        }
      }
      if (hit) logos[`${league}|${team}`] = { url: hit.logo, id: hit.id, name: hit.name };
      else missing.push(`${league}|${team}`);
    }
    // Help for the next alias: the names api-sports uses in this league (no extra request).
    const left = todo.filter(t => !logos[`${league}|${t}`]);
    if (left.length && lists.get(league)?.length) log(`${league}: api-sports team names (${APISPORTS_SEASON}): ${lists.get(league).map(t => t.name).join(', ')}`);
  }
  return { logos, missing, requests };
}

const SEARCH_AGAIN_DAYS = 7;   // a team api-sports could not match is retried once a week, not every run

/**
 * One step of the hockey run: keep tracking/hockey/team-logos.json up to date.
 * Logos from the schedules (NHL, SHL) are always refreshed; other leagues use api-sports only for
 * teams still without a logo, and only when a key is set. Returns the logo list for the app:
 * { "League|Team": url }.
 */
export async function updateLogos({ saved, games, now, apiKey = '', fetchImpl = fetch, wait = ms => new Promise(r => setTimeout(r, ms)), log = () => {} }) {
  const file = { schemaVersion: 1, logos: {}, tried: {}, ...(saved ?? {}) };
  let changed = false;
  if (file.matchVersion !== MATCH_VERSION) {
    // New matching rules: drop api-sports matches they would now reject and retry unmatched teams.
    for (const [key, v] of Object.entries(file.logos)) {
      if (v.from === 'api-sports' && !firstTeam(v.name)) { log(`Logos: ${key} dropped ("${v.name}" is not the first team).`); delete file.logos[key]; }
    }
    file.tried = {};
    file.matchVersion = MATCH_VERSION;
    changed = true;
  }
  for (const [key, url] of Object.entries(sourceLogos(games))) {
    if (file.logos[key]?.url !== url) { file.logos[key] = { url, from: 'schedule' }; changed = true; }
  }
  // Teams of the current season (games in the last 200 days or still to come).
  const recent = games.filter(g => g.startMs >= now - 200 * 86400000);
  const teamsByLeague = {};
  for (const g of recent) {
    if (!APISPORTS_LEAGUES[g.league]) continue;
    (teamsByLeague[g.league] ??= new Set()).add(g.home).add(g.away);
  }
  const today = new Date(now).toISOString().slice(0, 10);
  const due = {};
  for (const [league, set] of Object.entries(teamsByLeague)) {
    const list = [...set].filter(t => t && !file.logos[`${league}|${t}`] &&
      !(file.tried[`${league}|${t}`] && (now - Date.parse(file.tried[`${league}|${t}`])) / 86400000 < SEARCH_AGAIN_DAYS));
    if (list.length) due[league] = list.sort();
  }
  const dueCount = Object.values(due).reduce((n, l) => n + l.length, 0);
  if (dueCount && apiKey) {
    const api = async path => {
      const r = await fetchImpl(`https://v1.hockey.api-sports.io${path}`, { headers: { 'x-apisports-key': apiKey } });
      const j = await r.json();
      const errors = j?.errors && (Array.isArray(j.errors) ? j.errors.length : Object.keys(j.errors).length) ? JSON.stringify(j.errors) : '';
      if (errors) log(`Logos: api-sports ${path.split('?')[0]} answered ${errors}`);
      await wait(7000);   // free plan: 10 requests a minute
      return j;
    };
    const res = await fillLogos({ existing: Object.fromEntries(Object.entries(file.logos)), teamsByLeague: due, api, log });
    for (const [key, v] of Object.entries(res.logos)) if (!file.logos[key]) { file.logos[key] = { url: v.url, from: 'api-sports', id: v.id, name: v.name }; log(`Logos: ${key} = api-sports "${v.name}"`); changed = true; }
    for (const key of res.missing) { file.tried[key] = today; changed = true; }
    log(`Logos: ${dueCount - res.missing.length} of ${dueCount} new teams matched with ${res.requests} api-sports request(s)${res.missing.length ? `; still without a logo: ${res.missing.join(', ')}` : ''}.`);
  } else if (dueCount) {
    log(`Logos: ${dueCount} teams without a logo (no api-sports key in this run).`);
  }
  return { file, changed, forApp: Object.fromEntries(Object.entries(file.logos).map(([k, v]) => [k, v.url])) };
}
