"use strict";
// Read Portuguese bookmaker NBA player-prop lines from OddsPapi (NBA-18; bwin.pt since NBA-42).
//
// NBA-42 (12 Dec 2026): OddsPapi lost Betano completely for NBA games from 11 Dec (no Betano
// site among 290 bookmakers), so the snapshots now ask for bwin.pt, also licensed in Portugal.
// Older files hold betano.pt data: each file is read with the bookmaker it contains.
//
// /v4/odds-by-tournaments gives, per game, prices keyed by OddsPapi market ID and outcome ID.
// The line and the Over/Under side are not in those entries: they come from the market
// catalogue (/v4/markets). Only full-game markets (period "result", overtime included) for
// our eight markets are used, because that is how bets settle.

const FAMILIES = Object.freeze({
  'Over Under Player Points (incl. overtime)': 'PTS',
  'Over Under Player Rebounds (incl. overtime)': 'REB',
  'Over Under Player Assists (incl. overtime)': 'AST',
  'Over Under Player 3 Point FG (incl. overtime)': '3PT',
  'Over Under Player Points + Rebounds (incl. overtime)': 'PR',
  'Over Under Player Points + Assists (incl. overtime)': 'PA',
  'Over Under Player Assists + Rebounds (incl. overtime)': 'RA',
  'Over Under Player Points + Assists + Rebounds (incl. overtime)': 'PRA'
});
const BOOKMAKER = 'bwin.pt';                          // the fallback bookmaker (NBA-42: Betano is asked first)
const BOOKMAKERS = Object.freeze(['bwin.pt', 'betano.pt']);   // readable: current first, then history
const NBA_TOURNAMENT = 132;

const halfPoint = value => Number.isFinite(value) && value > 0 && Number.isInteger(value * 2) && !Number.isInteger(value);

// Keep only the catalogue entries we use: NBA (sport 11) full-game player props for our
// eight markets, with a half-point line and exactly one Over and one Under outcome.
// The full catalogue is ~20 MB; this subset is small enough to keep and reuse.
function compactCatalogue(catalogue) {
  const list = Array.isArray(catalogue) ? catalogue : catalogue?.data;
  if (!Array.isArray(list)) throw new Error('Unexpected catalogue format.');
  const markets = {};
  const seen = new Set();
  const duplicates = new Set();
  for (const def of list) {
    const id = String(def?.marketId ?? '');
    if (!id) continue;
    if (seen.has(id)) { duplicates.add(id); continue; }
    seen.add(id);
    const market = FAMILIES[String(def.marketName ?? '').trim()];
    if (Number(def.sportId) !== 11 || def.playerProp !== true || def.period !== 'result' || !market) continue;
    const line = Number(def.handicap);
    if (!halfPoint(line)) continue;
    const sides = {};
    for (const outcome of def.outcomes ?? []) {
      const name = String(outcome?.outcomeName ?? '').trim();
      if (name === 'Over' || name === 'Under') sides[String(outcome.outcomeId)] = name.toLowerCase();
    }
    if (Object.keys(sides).length !== 2 || new Set(Object.values(sides)).size !== 2) continue;
    markets[id] = { market, line, sides };
  }
  for (const id of duplicates) delete markets[id];   // an ID defined twice is ambiguous: never used
  return { schemaVersion: 1, source: 'oddspapi /v4/markets', entries: Object.keys(markets).length, markets };
}

// "Johnson, Jalen" -> "Jalen Johnson"
function displayName(name) {
  const text = String(name ?? '').trim();
  const comma = text.indexOf(',');
  return comma > 0 ? `${text.slice(comma + 1).trim()} ${text.slice(0, comma).trim()}` : text;
}

// One row per game, player, market and line, with both prices when Betano offers both.
// `bookmaker` null: per game, the first of BOOKMAKERS present (a snapshot holds exactly one).
function readBetanoLines(oddsPayload, compact, { bookmaker = null } = {}) {
  const fixtures = Array.isArray(oddsPayload) ? oddsPayload : oddsPayload?.data;
  if (!Array.isArray(fixtures)) throw new Error('Unexpected odds format.');
  const rows = new Map();
  const unknownMarkets = new Set();
  for (const fixture of fixtures) {
    const slug = bookmaker ?? BOOKMAKERS.find(b => fixture?.bookmakerOdds?.[b]);
    // NBA-47: a game listed without odds (no bookmakerOdds, or none for this bookmaker) is skipped;
    // before, one such game made the whole reply unreadable.
    const book = slug ? fixture?.bookmakerOdds?.[slug] ?? null : null;
    if (!book || fixture.statusId !== 0) continue;           // only games not started
    for (const [marketId, market] of Object.entries(book.markets ?? {})) {
      const def = compact.markets[marketId];
      if (!def) { unknownMarkets.add(marketId); continue; }
      for (const [outcomeId, outcome] of Object.entries(market.outcomes ?? {})) {
        const side = def.sides[outcomeId];
        if (!side) continue;
        for (const [playerKey, entry] of Object.entries(outcome.players ?? {})) {
          if (!entry?.playerName || !Number.isFinite(entry.price) || entry.price <= 1) continue;
          const key = [fixture.fixtureId, playerKey, def.market, def.line].join('|');
          const row = rows.get(key) ?? {
            fixtureId: String(fixture.fixtureId), startTime: fixture.startTime,
            participants: [fixture.participant1Id, fixture.participant2Id],
            oddspapiPlayerId: String(playerKey), playerName: displayName(entry.playerName),
            bookmaker: slug, market: def.market, line: def.line, over: null, under: null,
            active: true, changedAt: null, marketActive: market.marketActive !== false && book.suspended !== true
          };
          row[side] = entry.price;
          row.active = row.active && entry.active !== false;
          const changed = entry.changedAt ?? entry.bookmakerChangedAt ?? null;
          if (changed && (!row.changedAt || changed > row.changedAt)) row.changedAt = changed;
          rows.set(key, row);
        }
      }
    }
  }
  const lines = [...rows.values()]
    .map(row => ({ ...row, twoSided: row.over !== null && row.under !== null,
      margin: row.over !== null && row.under !== null ? 1 / row.over + 1 / row.under - 1 : null }))
    .sort((a, b) => String(a.startTime ?? '').localeCompare(String(b.startTime ?? '')) || a.playerName.localeCompare(b.playerName) ||
      a.market.localeCompare(b.market) || a.line - b.line);
  return { lines, unknownMarketIds: [...unknownMarkets].sort() };
}

// Accents, punctuation and name suffixes (Jr., III) are removed before comparing names.
// Only exact matches of the normalised name are used; ambiguous or unknown names are
// reported, never guessed.
function normaliseName(name) {
  return String(name ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/\b(jr|sr|ii|iii|iv|v)\b\.?/g, ' ').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
}

module.exports = { FAMILIES, BOOKMAKER, BOOKMAKERS, NBA_TOURNAMENT, compactCatalogue, displayName, readBetanoLines, normaliseName };
