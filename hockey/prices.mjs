// Betano prices for the hockey forecasts (Hockey Tracker, NBA-56).
//
// Reads the daily OddsPapi snapshots copied into raw/hockey/odds/ (see odds-copy.mjs), keeps
// Betano's regulation (60 min) markets and matches each OddsPapi fixture to one of our games:
// same league, start within 90 minutes, and both team names sharing a word (accents removed).
// A fixture that matches no game, or more than one, is left out: never guessed.
//
// Markets (OddsPapi catalogue, 18 Dec 2026): 153 Regular Time Result, outcomes 153 = 1,
// 154 = X, 155 = 2; Total for 60 minutes: 1522/1523 = over/under 4.5, 1526/1527 = 5.5,
// 1530/1531 = 6.5.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export const TOURNAMENT_LEAGUE = Object.freeze({
  234: 'NHL', 134: 'Liiga', 225: 'DEL', 237: 'CZ', 236: 'SK', 128: 'NLA', 261: 'SHL', 844: 'AHL', 256: 'ICEHL', 257: 'DK',
});
const OUTCOMES = Object.freeze({
  p1: ['153', '153'], px: ['153', '154'], p2: ['153', '155'],
  o45: ['1522', '1522'], u45: ['1522', '1523'], o55: ['1526', '1526'], u55: ['1526', '1527'], o65: ['1530', '1530'], u65: ['1530', '1531'],
});

const STOP = new Set(['hc', 'ec', 'ehc', 'sc', 'ev', 'erc', 'hk', 'bk', 'fc', 'ik', 'if', 'the', 'de', 'u20', 'hockey']);
// League names that share no word with the bookmaker's name for the same team.
// FTC-Telekom = Ferencvaros-Esmtk, Hr. Králové = Mountfield HK (both missed on 20 Dec).
const ALIASES = Object.freeze({ 'sudtirol': 'bolzano', 'vsv': 'villacher', 'timra': 'timraa', 'ftc': 'ferencvaros', 'kralove': 'mountfield' });
export function nameTokens(name) {
  const base = String(name ?? '').replace(/ø/gi, 'o').replace(/æ/gi, 'ae');
  const tokens = nameTokensRaw(base);
  for (const t of [...tokens]) if (ALIASES[t]) tokens.add(ALIASES[t]);
  return tokens;
}
function nameTokensRaw(name) {
  return new Set(String(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/ö/g, 'o').replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((t) => t.length >= 3 && !STOP.has(t)));
}
export function nameMatch(a, b) {
  const A = nameTokens(a), B = nameTokens(b);
  let score = 0;
  for (const x of A) for (const y of B) {
    if (x === y) score += 2;
    else if (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x))) score += 1;
  }
  return score;
}

const price = (book, [m, o]) => {
  const v = book?.markets?.[m]?.outcomes?.[o]?.players?.['0']?.price;
  return Number.isFinite(v) && v > 1 ? v : null;
};

/** Fixtures with Betano regulation prices from one raw /v4/odds-by-tournaments reply. */
export function readFixtures(payload, participants, bookmaker = 'betano.pt') {
  const rows = Array.isArray(payload) ? payload : payload?.data ?? [];
  const out = [];
  for (const f of rows) {
    const league = TOURNAMENT_LEAGUE[f?.tournamentId];
    const book = f?.bookmakerOdds?.[bookmaker];
    if (!league || !book) continue;
    const odds = Object.fromEntries(Object.entries(OUTCOMES).map(([k, path]) => [k, price(book, path)]));
    if (!odds.p1 && !odds.o55) continue;
    out.push({ fixtureId: String(f.fixtureId), league, startMs: Date.parse(f.startTime),
      home: participants[String(f.participant1Id)] ?? null, away: participants[String(f.participant2Id)] ?? null, odds });
  }
  return out;
}

/** Match fixtures to forecasts. Returns Map(forecastId -> fixture). */
export function matchFixtures(forecasts, fixtures) {
  const pairs = [];
  for (const f of forecasts) {
    const start = Date.parse(f.start);
    for (const x of fixtures) {
      if (x.league !== f.league || Math.abs(x.startMs - start) > 90 * 60_000) continue;
      const h = nameMatch(f.homeName ?? f.home, x.home), a = nameMatch(f.awayName ?? f.away, x.away);
      if (h > 0 && a > 0) pairs.push({ f: f.id, x, score: h + a });
    }
  }
  // Unique on both sides: drop any forecast or fixture that has two candidates.
  const countF = new Map(), countX = new Map();
  for (const p of pairs) { countF.set(p.f, (countF.get(p.f) ?? 0) + 1); countX.set(p.x.fixtureId, (countX.get(p.x.fixtureId) ?? 0) + 1); }
  return new Map(pairs.filter((p) => countF.get(p.f) === 1 && countX.get(p.x.fixtureId) === 1).map((p) => [p.f, p.x]));
}

/** All Betano fixtures stored for one slate day (both league groups). */
export function loadDayFixtures(dataDir, day) {
  const dir = join(dataDir, 'raw', 'hockey', 'odds');
  const pf = join(dir, 'participants.json');
  if (!existsSync(pf)) return [];
  const participants = JSON.parse(readFileSync(pf, 'utf8'));
  const out = [];
  for (const name of [`snapshot-${day}.json.gz`, `snapshot-${day}-B.json.gz`]) {
    const f = join(dir, name);
    if (!existsSync(f)) continue;
    try { out.push(...readFixtures(JSON.parse(gunzipSync(readFileSync(f)).toString('utf8')), participants)); } catch { /* unreadable: skipped */ }
  }
  return out;
}

/**
 * Closing prices (NBA-65) from one stored /v4/historical-odds history: for each line, the last
 * price Betano showed as active before face-off. In-play prices after the start are ignored.
 */
export function closingOdds(history, startMs) {
  if (!history?.markets || !Number.isFinite(startMs)) return null;
  const out = {};
  for (const [k, [m, o]] of Object.entries(OUTCOMES)) {
    const ticks = history.markets?.[m]?.outcomes?.[o]?.players?.['0'];
    if (!Array.isArray(ticks)) continue;
    let last = null;
    for (const t of ticks) {
      const at = Date.parse(t?.createdAt ?? '');
      if (!(at < startMs) || t?.active === false || !(Number.isFinite(t?.price) && t.price > 1)) continue;
      if (!last || at >= last.at) last = { at, price: t.price };
    }
    if (last) out[k] = last.price;
  }
  return Object.keys(out).length ? out : null;
}

/** Stored closing history for one OddsPapi fixture, or null. */
export function loadClosing(dataDir, fixtureId) {
  if (!/^[\w-]+$/.test(String(fixtureId ?? ''))) return null;
  const f = join(dataDir, 'raw', 'hockey', 'odds', 'closing', `${fixtureId}.json.gz`);
  if (!existsSync(f)) return null;
  try { return JSON.parse(gunzipSync(readFileSync(f)).toString('utf8')); } catch { return null; }
}

/** Betano's margin-free 1X2 probabilities. */
export function marginFree(odds) {
  if (!odds?.p1 || !odds?.px || !odds?.p2) return null;
  const s = 1 / odds.p1 + 1 / odds.px + 1 / odds.p2;
  return { home: 1 / odds.p1 / s, draw: 1 / odds.px / s, away: 1 / odds.p2 / s, margin: s - 1 };
}

/** Every stored Betano fixture of one league (all snapshot files, newest copy of each fixture). */
export function loadAllFixtures(dataDir, league) {
  const dir = join(dataDir, 'raw', 'hockey', 'odds');
  const pf = join(dir, 'participants.json');
  if (!existsSync(pf)) return [];
  const participants = JSON.parse(readFileSync(pf, 'utf8'));
  const byId = new Map();
  for (const name of readdirSync(dir).filter((f) => /^snapshot-\d{4}-\d{2}-\d{2}(-B)?\.json\.gz$/.test(f)).sort()) {
    try {
      for (const x of readFixtures(JSON.parse(gunzipSync(readFileSync(join(dir, name))).toString('utf8')), participants)) {
        if (x.league === league) byId.set(x.fixtureId, x);
      }
    } catch { /* unreadable: skipped */ }
  }
  return [...byId.values()];
}
