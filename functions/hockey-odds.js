"use strict";
// Hockey odds (Hockey Tracker, owner-approved 18 Dec 2026): TWO OddsPapi requests a day, at
// 12:00 Lisbon (before the earliest games), with Betano's odds for 10 leagues
// (/v4/odds-by-tournaments takes up to 5 leagues per request): NHL, Liiga, DEL, Czech and
// Slovak Extraliga, then Swiss National League, SHL, AHL, ICE Hockey League, Denmark.
// Closing prices: the morning after, /v4/historical-odds (free, no quota, settled games only,
// one call per game, 3 s apart) keeps Betano's price history for the regulation 1X2 and totals.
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
// Lisbon clock: every day at 12:00 (owner, 19 Dec 2026), before the earliest games
// (weekend Liiga 15:00, SHL 14:00, Sunday DEL from about 13:00).
const WINDOW = Object.freeze({ fromMinute: 12 * 60, untilMinute: 12 * 60 + 40 });
// IDs from the one-time /v4/tournaments lookup (18 Dec 2026, stored in _internal/hockeyOddsSetup).
const GROUPS = Object.freeze({
  A: Object.freeze({ NHL: 234, Liiga: 134, DEL: 225, CZ: 237, SK: 236 }),
  B: Object.freeze({ NLA: 128, SHL: 261, AHL: 844, ICEHL: 256, DK: 257 }),
});
// Regulation (60 min) markets from the catalogue: 153 = Regular Time Result (1/X/2);
// 1522-1531 = Total 4.5 / 5 / 5.5 / 6 / 6.5 for the 60 minutes.
const CLOSING_MARKETS = Object.freeze(["153", "1522", "1524", "1526", "1528", "1530"]);
const CLOSING_WINDOW = Object.freeze({ fromMinute: 7 * 60, untilMinute: 11 * 60 + 30 });   // before any snapshot window
const CLOSING_PER_TICK = 25;
// Price histories are also fetched for games the 12:00 reply had no Betano odds for (29 Dec 2026:
// 6 Liiga/DEL games, although Betano showed prices before 12:00), and for the last few slates,
// so a missed morning is caught up. All free calls; each game is tried at most twice.
const CLOSING_LOOKBACK_DAYS = 5;
// Hockey run starts (GitHub's own schedule is hours late). Lisbon minutes; each slot starts the
// run once a day, within the hour after it: 06:30 settles the night's NHL games and freezes the
// day's forecasts, 12:45 is a backup for the start right after the snapshot, 22:30 settles the
// European evening games.
const RUN_SLOTS = Object.freeze([6 * 60 + 30, 12 * 60 + 45, 22 * 60 + 30]);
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

/** Start the hockey run in its daily slots, once each (state in _internal/hockeyRunSlots). */
async function maybeStartHockeyRun({ db, nowMs, startRun }) {
  if (!startRun) return { started: false };
  const { hour, minute } = lisbonParts(nowMs);
  const m = hour * 60 + minute;
  const slot = RUN_SLOTS.find(s => m >= s && m < s + 60);
  if (slot === undefined) return { started: false };
  const day = slateDay(nowMs);
  const key = `${day}@${slot}`;
  const ref = db.doc("_internal/hockeyRunSlots");
  const claimed = await db.runTransaction(async transaction => {
    const snap = await transaction.get(ref);
    const done = snap.exists ? snap.data().done ?? [] : [];
    if (done.includes(key)) return false;
    transaction.set(ref, { done: [...done, key].slice(-20) }, { merge: true });
    return true;
  });
  if (!claimed) return { started: false };
  const result = await startRun();
  return { started: !!result?.ok, slot: key, status: result?.status ?? result?.reason ?? null };
}

async function runHockeyOddsTick({ db, nowMs, reserve, getApiKey, fetchImpl, serverTimestamp, bookmaker = "betano.pt", startRun = null }) {
  const runStart = await maybeStartHockeyRun({ db, nowMs, startRun });
  const result = await runHockeyOddsTickInner({ db, nowMs, reserve, getApiKey, fetchImpl, serverTimestamp, bookmaker });
  // Right after a snapshot is saved, start the hockey run so prices reach the app before puck drop.
  const saved = Object.values(result).some(r => r && typeof r === "object" && Number.isFinite(r.fixtures));
  if (saved && startRun) result.runStarted = (await startRun())?.ok ?? false;
  if (runStart.slot) result.slotRun = runStart;
  return result;
}

async function runHockeyOddsTickInner({ db, nowMs, reserve, getApiKey, fetchImpl, serverTimestamp, bookmaker }) {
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

  // Closing prices for yesterday's games (free calls), in the morning window.
  if (inClockWindow(nowMs, CLOSING_WINDOW)) return runClosing({ db, nowMs, apiKey, fetchImpl, bookmaker });

  // The daily snapshot: one request per league group, each with its own record and 2 attempts.
  if (!inWindow(nowMs)) return { ran: false };
  const day = slateDay(nowMs);
  const results = {};
  for (const [group, leagues] of Object.entries(GROUPS)) {
    const dayRef = db.collection("hockeyOddsSnapshots").doc(group === "A" ? day : `${day}-${group}`);
    const claim = await db.runTransaction(async transaction => {
      const snap = await transaction.get(dayRef);
      const rec = snap.exists ? snap.data() : {};
      if (rec.takenAt || (rec.attempts ?? 0) >= MAX_ATTEMPTS) return false;
      transaction.set(dayRef, { slateDay: day, group, attempts: (rec.attempts ?? 0) + 1, updatedAt: serverTimestamp() }, { merge: true });
      return true;
    });
    if (!claim) continue;
    await reserve(1);
    const r = await getText({ fetchImpl, path: "/v4/odds-by-tournaments",
      params: { tournamentIds: Object.values(leagues).join(","), bookmaker, oddsFormat: "decimal", language: "en" }, apiKey });
    const takenAt = new Date(nowMs).toISOString();
    if (!r.ok) {
      await dayRef.set({ lastError: { reason: r.status ? `HTTP ${r.status}` : r.reason, at: takenAt } }, { merge: true });
      results[group] = { error: r.status ?? r.reason };
      continue;
    }
    const raw = zlib.gzipSync(Buffer.from(r.text, "utf8"));
    let fixtures = null;
    try { const p = JSON.parse(r.text); fixtures = (Array.isArray(p) ? p : p?.data ?? []).length; } catch { fixtures = null; }
    const rawStored = raw.length <= RAW_LIMIT_BYTES;
    await dayRef.set({ takenAt, bookmaker, tournaments: { ...leagues }, fixtures, responseBytes: Buffer.byteLength(r.text),
      rawStored, ...(rawStored ? { gzip: raw } : {}), lastError: null }, { merge: true });
    results[group] = { fixtures, rawStored };
    await new Promise(res => setTimeout(res, 600));   // OddsPapi: at least 0.5 s between calls
  }
  return { ran: Object.keys(results).length > 0, slateDay: day, ...results };
}

function inClockWindow(nowMs, w) {
  const { hour, minute } = lisbonParts(nowMs);
  const m = hour * 60 + minute;
  return m >= w.fromMinute && m < w.untilMinute;
}

/** Keep only the regulation 1X2 and totals of one bookmaker from a historical-odds reply. */
function slimHistory(payload, bookmaker) {
  const book = payload?.bookmakers?.[bookmaker] ?? payload?.data?.bookmakers?.[bookmaker];
  if (!book?.markets) return null;
  const markets = {};
  for (const id of CLOSING_MARKETS) if (book.markets[id]) markets[id] = book.markets[id];
  return { fixtureId: payload.fixtureId ?? payload?.data?.fixtureId ?? null, bookmaker, markets };
}

/** The last price of each outcome at or before `atIso`, from a slim history (null if none). */
function priceAt(slim, atIso) {
  if (!slim?.markets || !atIso) return null;
  const at = Date.parse(atIso);
  const out = {};
  for (const [marketId, m] of Object.entries(slim.markets)) {
    for (const [outcomeId, o] of Object.entries(m?.outcomes ?? {})) {
      const rows = (o?.players?.["0"] ?? []).filter(p => Date.parse(p.createdAt) <= at && p.active !== false && Number(p.price) > 1);
      const last = rows.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
      if (last) (out[marketId] ??= {})[outcomeId] = { price: last.price, createdAt: last.createdAt };
    }
  }
  return Object.keys(out).length ? out : null;
}

async function runClosing({ db, nowMs, apiKey, fetchImpl, bookmaker }) {
  const done = [];
  for (let back = 1; back <= CLOSING_LOOKBACK_DAYS; back++) {
    const day = slateDay(nowMs - back * 24 * 3600 * 1000);
    for (const docId of [day, `${day}-B`]) {
      const snap = await db.collection("hockeyOddsSnapshots").doc(docId).get();
      const rec = snap.exists ? snap.data() : null;
      if (!rec?.gzip) continue;
      let fixtures = [];
      try {
        const text = zlib.gunzipSync(Buffer.from(rec.gzip)).toString("utf8");
        const p = JSON.parse(text);
        fixtures = Array.isArray(p) ? p : p?.data ?? [];
      } catch { fixtures = []; }
      for (const f of fixtures) {
        if (done.length >= CLOSING_PER_TICK) break;
        if (!f?.fixtureId || !(Date.parse(f.startTime) < nowMs - 4 * 3600 * 1000)) continue;
        const ref = db.collection("hockeyClosing").doc(String(f.fixtureId));
        const have = await ref.get();
        if (have.exists && (have.data().stored || (have.data().attempts ?? 0) >= 2)) continue;
        const missing = !f?.bookmakerOdds?.[bookmaker];
        // Free endpoint: no reserve(); OddsPapi asks for 3 s between calls.
        const r = await getText({ fetchImpl, path: "/v4/historical-odds", params: { fixtureId: f.fixtureId, bookmakers: bookmaker }, apiKey });
        const attempts = (have.exists ? have.data().attempts ?? 0 : 0) + 1;
        let slim = null;
        if (r.ok) { try { slim = slimHistory(JSON.parse(r.text), bookmaker); } catch { slim = null; } }
        // A game missing from the 12:00 reply: keep the prices Betano already showed at the snapshot
        // time, marked as filled from the history (used only as a labelled research fill, never official).
        const fill = missing && slim ? priceAt(slim, rec.takenAt) : null;
        await ref.set({ slateDay: day, fixtureId: String(f.fixtureId), attempts, at: new Date(nowMs).toISOString(),
          missingAtSnapshot: missing, ...(missing ? { snapshotAt: rec.takenAt ?? null, fillAtSnapshot: fill } : {}),
          stored: !!slim, ...(slim ? { gzip: zlib.gzipSync(Buffer.from(JSON.stringify(slim), "utf8")) } : { error: r.ok ? "no Betano history" : (r.status ? `HTTP ${r.status}` : r.reason) }) }, { merge: true });
        done.push(f.fixtureId);
        await new Promise(res => setTimeout(res, 3100));
      }
    }
  }
  return { ran: done.length > 0, closing: done.length };
}

module.exports = { HOCKEY_SPORT, LEAGUES, WINDOW, GROUPS, RUN_SLOTS, maybeStartHockeyRun, CLOSING_MARKETS, pickTournaments, compactHockeyMarkets, inWindow, slimHistory, priceAt, runHockeyOddsTick };
