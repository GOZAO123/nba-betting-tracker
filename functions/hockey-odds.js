"use strict";
// Hockey odds (Hockey Tracker, owner-approved 18 Dec 2026): ONE OddsPapi request a day, at
// about 15:45 Lisbon (before the 16:30 Liiga games), with Betano's odds for NHL, Liiga and
// DEL together (/v4/odds-by-tournaments takes up to 5 leagues per request).
//
// One-time setup, 3 requests, stored in Firestore and never repeated while present:
//   /v4/tournaments?sportId=15   which IDs are NHL, Liiga and DEL
//   /v4/participants?sportId=15  team names (the odds reply has only participant IDs)
//   /v4/markets                  what each market ID means (kept: ice hockey, not player props)
//
// Budget: every request goes through the shared daily guard (now 8 a day, owner 18 Dec), and
// hockey may only use what is left after keeping the NBA's 5 a day free (reserveHockey in
// index.js). The raw reply is kept gzipped; the hockey run in nba-betting-data reads it,
// matches games and compares prices with the frozen forecasts. Nothing here decides a bet.

const zlib = require("node:zlib");
const { slateDay, lisbonParts } = require("./betano-snapshot");

const HOCKEY_SPORT = 15;
const LEAGUES = Object.freeze([
  { key: "NHL", country: /usa|united states|north america|international/i, name: /^nhl$/i },
  { key: "Liiga", country: /finland/i, name: /^liiga$/i },
  { key: "DEL", country: /germany/i, name: /^del$/i },
]);
const WINDOW = Object.freeze({ fromMinute: 15 * 60 + 45, untilMinute: 16 * 60 + 25 });   // Lisbon clock
const MAX_ATTEMPTS = 2;
const RAW_LIMIT_BYTES = 900 * 1024;

async function getText({ fetchImpl, path, params, apiKey, timeoutMs = 30000 }) {
  const url = new URL(`https://api.oddspapi.io${path}`);
  for (const [k, v] of Object.entries(params ?? {})) url.searchParams.set(k, String(v));
  url.searchParams.set("apiKey", apiKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    // The URL holds the key: never log it, never put it in an error.
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, text: await response.text() };
  } catch (error) {
    return { ok: false, status: null, reason: error?.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

/** Pick NHL, Liiga and DEL from the tournament list; null for a league not found (never guessed). */
function pickTournaments(list) {
  const rows = Array.isArray(list) ? list : list?.data ?? [];
  const out = {};
  for (const league of LEAGUES) {
    const hits = rows.filter(t => league.name.test(String(t?.tournamentName ?? "").trim()) && league.country.test(String(t?.categoryName ?? "")));
    out[league.key] = hits.length === 1 ? Number(hits[0].tournamentId) : null;
  }
  return out;
}

/** Keep ice-hockey team markets only (no player props), small enough for one document. */
function compactHockeyMarkets(list) {
  const rows = Array.isArray(list) ? list : list?.data ?? [];
  const out = {};
  for (const m of rows) {
    if (Number(m?.sportId) !== HOCKEY_SPORT || m?.playerProp === true) continue;
    out[String(m.marketId)] = {
      n: m.marketName ?? null, p: m.period ?? null, h: m.handicap ?? null, t: m.marketType ?? null,
      o: (m.outcomes ?? []).map(o => [String(o.outcomeId), o.outcomeName ?? null]),
    };
  }
  return out;
}

function inWindow(nowMs) {
  const { hour, minute } = lisbonParts(nowMs);
  const m = hour * 60 + minute;
  return m >= WINDOW.fromMinute && m < WINDOW.untilMinute;
}

async function runHockeyOddsTick({ db, nowMs, reserve, getApiKey, fetchImpl, serverTimestamp, bookmaker = "betano.pt" }) {
  const setupRef = db.doc("_internal/hockeyOddsSetup");
  const setupSnap = await setupRef.get();
  const setup = setupSnap.exists ? setupSnap.data() : {};
  const apiKey = getApiKey();
  if (!apiKey) return { ran: false, error: "missing key" };

  // One-time setup, one piece per tick so a failure never repeats the others.
  if (!setup.tournaments) {
    await reserve(1);
    const r = await getText({ fetchImpl, path: "/v4/tournaments", params: { sportId: HOCKEY_SPORT, language: "en" }, apiKey });
    if (!r.ok) { await setupRef.set({ lastError: r.status ? `HTTP ${r.status}` : r.reason }, { merge: true }); return { ran: true, setup: "tournaments", error: r.status ?? r.reason }; }
    const list = JSON.parse(r.text);
    const rows = Array.isArray(list) ? list : list?.data ?? [];
    await setupRef.set({ tournaments: pickTournaments(list), tournamentCount: rows.length,
      tournamentList: rows.map(t => [t.tournamentId, t.tournamentName, t.categoryName]).slice(0, 3000).map(x => x.join("|")),
      tournamentsAt: new Date(nowMs).toISOString(), lastError: null }, { merge: true });
    return { ran: true, setup: "tournaments" };
  }
  if (!setup.participantsAt) {
    await reserve(1);
    const r = await getText({ fetchImpl, path: "/v4/participants", params: { sportId: HOCKEY_SPORT, language: "en" }, apiKey });
    if (!r.ok) { await setupRef.set({ lastError: r.status ? `HTTP ${r.status}` : r.reason }, { merge: true }); return { ran: true, setup: "participants", error: r.status ?? r.reason }; }
    const gz = zlib.gzipSync(Buffer.from(r.text, "utf8"));
    await db.doc("_internal/hockeyParticipants").set({ gzip: gz, bytes: Buffer.byteLength(r.text), at: new Date(nowMs).toISOString() });
    await setupRef.set({ participantsAt: new Date(nowMs).toISOString(), lastError: null }, { merge: true });
    return { ran: true, setup: "participants" };
  }
  if (!setup.marketsAt) {
    await reserve(1);
    const r = await getText({ fetchImpl, path: "/v4/markets", params: { language: "en" }, apiKey, timeoutMs: 60000 });
    if (!r.ok) { await setupRef.set({ lastError: r.status ? `HTTP ${r.status}` : r.reason }, { merge: true }); return { ran: true, setup: "markets", error: r.status ?? r.reason }; }
    const compact = compactHockeyMarkets(JSON.parse(r.text));
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(compact), "utf8"));
    await db.doc("_internal/hockeyMarkets").set({ gzip: gz, count: Object.keys(compact).length, at: new Date(nowMs).toISOString() });
    await setupRef.set({ marketsAt: new Date(nowMs).toISOString(), lastError: null }, { merge: true });
    return { ran: true, setup: "markets" };
  }

  // The daily snapshot.
  if (!inWindow(nowMs)) return { ran: false };
  const day = slateDay(nowMs);
  const dayRef = db.collection("hockeyOddsSnapshots").doc(day);
  const claim = await db.runTransaction(async transaction => {
    const snap = await transaction.get(dayRef);
    const rec = snap.exists ? snap.data() : {};
    if (rec.takenAt || (rec.attempts ?? 0) >= MAX_ATTEMPTS) return false;
    transaction.set(dayRef, { slateDay: day, attempts: (rec.attempts ?? 0) + 1, updatedAt: serverTimestamp() }, { merge: true });
    return true;
  });
  if (!claim) return { ran: false, slateDay: day };
  const ids = Object.entries(setup.tournaments).filter(([, id]) => Number.isFinite(id));
  if (!ids.length) return { ran: false, slateDay: day, error: "no tournaments" };
  await reserve(1);
  const r = await getText({ fetchImpl, path: "/v4/odds-by-tournaments",
    params: { tournamentIds: ids.map(([, id]) => id).join(","), bookmaker, oddsFormat: "decimal", language: "en" }, apiKey });
  const takenAt = new Date(nowMs).toISOString();
  if (!r.ok) {
    await dayRef.set({ lastError: { reason: r.status ? `HTTP ${r.status}` : r.reason, at: takenAt } }, { merge: true });
    return { ran: true, slateDay: day, error: r.status ?? r.reason };
  }
  const raw = zlib.gzipSync(Buffer.from(r.text, "utf8"));
  let fixtures = null;
  try { const p = JSON.parse(r.text); fixtures = (Array.isArray(p) ? p : p?.data ?? []).length; } catch { fixtures = null; }
  await dayRef.set({ takenAt, bookmaker, tournaments: Object.fromEntries(ids), fixtures, responseBytes: Buffer.byteLength(r.text),
    rawStored: raw.length <= RAW_LIMIT_BYTES, ...(raw.length <= RAW_LIMIT_BYTES ? { gzip: raw } : {}), lastError: null }, { merge: true });
  return { ran: true, slateDay: day, fixtures, rawStored: raw.length <= RAW_LIMIT_BYTES };
}

module.exports = { HOCKEY_SPORT, LEAGUES, WINDOW, pickTournaments, compactHockeyMarkets, inWindow, runHockeyOddsTick };
