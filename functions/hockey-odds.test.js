"use strict";
// SYNTHETIC data only: no real OddsPapi request, key or Firestore is used.
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { pickTournaments, compactHockeyMarkets, inWindow, runHockeyOddsTick, slimHistory, GROUPS } = require("./hockey-odds");
const { budgetAllows, ODDSPAPI_REQUESTS_PER_UTC_DAY } = require("./oddspapi-budget");

test("daily budget: 8 in total, hockey never takes the NBA's 5", () => {
  assert.equal(ODDSPAPI_REQUESTS_PER_UTC_DAY, 8);
  assert.equal(budgetAllows({ reserved: 7, hockey: 0 }, "nba", 1), true);
  assert.equal(budgetAllows({ reserved: 8, hockey: 0 }, "nba", 1), false);
  assert.equal(budgetAllows({ reserved: 0, hockey: 0 }, "hockey", 1), true);     // 1 + 5 kept for NBA = 6
  assert.equal(budgetAllows({ reserved: 2, hockey: 2 }, "hockey", 1), true);     // 3 hockey + 5 kept = 8
  assert.equal(budgetAllows({ reserved: 3, hockey: 3 }, "hockey", 1), false);    // hockey at most 3 a day
  assert.equal(budgetAllows({ reserved: 4, hockey: 1 }, "hockey", 1), true);     // NBA used 3, 2 kept: 5 + 2 = 7
  assert.equal(budgetAllows({ reserved: 7, hockey: 2 }, "hockey", 1), true);     // NBA used 5: nothing to keep, 8
  assert.equal(budgetAllows({ reserved: 5, hockey: 0 }, "hockey", 1), true);
  assert.equal(budgetAllows({ reserved: 3, hockey: 0 }, "hockey", 1), true);     // 4 + 2 kept = 6
  assert.equal(budgetAllows({ reserved: 4, hockey: 2 }, "hockey", 1), true);     // NBA used 2, keep 3: 5 + 3 = 8
});

test("tournament IDs are taken only on an exact, unique match", () => {
  const list = [
    { tournamentId: 234, tournamentName: "NHL", categoryName: "USA" },
    { tournamentId: 11, tournamentName: "Liiga", categoryName: "Finland" },
    { tournamentId: 12, tournamentName: "Mestis", categoryName: "Finland" },
    { tournamentId: 21, tournamentName: "DEL", categoryName: "Germany" },
    { tournamentId: 22, tournamentName: "DEL 2", categoryName: "Germany" },
  ];
  assert.deepEqual(pickTournaments(list), { NHL: 234, Liiga: 11, DEL: 21 });
  assert.deepEqual(pickTournaments([...list, { tournamentId: 99, tournamentName: "Liiga", categoryName: "Finland" }]).Liiga, null);
});

test("market catalogue keeps ice-hockey team markets only", () => {
  const c = compactHockeyMarkets([
    { marketId: 1, sportId: 15, marketName: "1X2", period: "regulartime", handicap: 0, marketType: "1x2", playerProp: false, outcomes: [{ outcomeId: 1, outcomeName: "1" }] },
    { marketId: 2, sportId: 15, marketName: "Player goals", playerProp: true, outcomes: [] },
    { marketId: 3, sportId: 11, marketName: "Moneyline", playerProp: false, outcomes: [] },
  ]);
  assert.deepEqual(Object.keys(c), ["1"]); assert.equal(c["1"].p, "regulartime"); assert.deepEqual(c["1"].o, [["1", "1"]]);
});

test("daily window: weekdays 15:45-16:25, weekends 12:00-12:40 Lisbon", () => {
  assert.equal(inWindow(Date.parse("2026-12-18T15:44:00Z")), false);   // Friday
  assert.equal(inWindow(Date.parse("2026-12-18T15:45:00Z")), true);
  assert.equal(inWindow(Date.parse("2026-12-18T16:25:00Z")), false);
  assert.equal(inWindow(Date.parse("2026-12-19T12:00:00Z")), true);    // Saturday
  assert.equal(inWindow(Date.parse("2026-12-19T15:45:00Z")), false);
  assert.equal(inWindow(Date.parse("2026-12-20T12:30:00Z")), true);    // Sunday
  assert.equal(inWindow(Date.parse("2027-04-08T14:50:00Z")), true);    // Thursday 15:50 Lisbon summer time
});

function fakeDb() {
  const docs = new Map();
  const merge = (path, data, opt) => docs.set(path, opt?.merge ? { ...(docs.get(path) ?? {}), ...data } : { ...data });
  const ref = (path) => ({ path, async get() { const d = docs.get(path); return { exists: !!d, data: () => d }; }, async set(data, opt) { merge(path, data, opt); } });
  return {
    docs,
    doc: ref,
    collection: (c) => ({ doc: (id) => ref(`${c}/${id}`) }),
    async runTransaction(fn) { return fn({ get: (r) => r.get(), set: (r, d, o) => merge(r.path, d, o) }); },
  };
}

test("setup takes one request per tick, then one snapshot a day inside the window", async () => {
  const db = fakeDb();
  const calls = [];
  let reserved = 0;
  const replies = {
    "/v4/tournaments": [{ tournamentId: 234, tournamentName: "NHL", categoryName: "USA" }, { tournamentId: 11, tournamentName: "Liiga", categoryName: "Finland" }, { tournamentId: 21, tournamentName: "DEL", categoryName: "Germany" }],
    "/v4/participants": { 1: "Team A", 2: "Team B" },
    "/v4/markets": [{ marketId: 5, sportId: 15, marketName: "1X2", period: "regulartime", playerProp: false, outcomes: [] }],
    "/v4/odds-by-tournaments": [{ fixtureId: "f1", participant1Id: 1, participant2Id: 2, tournamentId: 11, startTime: "2026-12-19T16:30:00Z", bookmakerOdds: {} }],
  };
  const fetchImpl = async (url) => { calls.push(url.pathname + (url.searchParams.get("tournamentIds") ? `?${url.searchParams.get("tournamentIds")}` : "")); return { ok: true, text: async () => JSON.stringify(replies[url.pathname]) }; };
  const base = { db, reserve: async (n) => { reserved += n; }, getApiKey: () => "k", fetchImpl, serverTimestamp: () => "ts" };
  const morning = Date.parse("2026-12-18T12:00:00Z");
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning })).setup, "tournaments");
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning + 9e5 })).setup, "participants");
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning + 18e5 })).setup, "markets");
  assert.deepEqual(db.docs.get("_internal/hockeyOddsSetup").tournaments, { NHL: 234, Liiga: 11, DEL: 21 });
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning + 27e5 })).ran, false);   // outside the window: nothing
  const r = await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T15:45:00Z") });
  assert.equal(r.A.fixtures, 1); assert.equal(r.B.fixtures, 1);
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T16:00:00Z") })).ran, false);   // once a day
  assert.equal(reserved, 5);   // 3 setup + 2 groups
  assert.deepEqual(calls.slice(-2), ["/v4/odds-by-tournaments?234,134,225,237,236", "/v4/odds-by-tournaments?128,261,844,256,257"]);
  const snap = db.docs.get("hockeyOddsSnapshots/2026-12-18");
  assert.equal(JSON.parse(zlib.gunzipSync(snap.gzip).toString())[0].fixtureId, "f1");
  assert.ok(db.docs.get("hockeyOddsSnapshots/2026-12-18-B").takenAt);
});

test("a failed snapshot is retried once in the window, then left", async () => {
  const db = fakeDb();
  await db.doc("_internal/hockeyOddsSetup").set({ tournaments: { NHL: 234 }, participantsAt: "x", marketsAt: "x" });
  let n = 0;
  const base = { db, reserve: async () => {}, getApiKey: () => "k", fetchImpl: async () => { n++; return { ok: false, status: 500 }; }, serverTimestamp: () => "ts" };
  await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T15:45:00Z") });
  await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T16:00:00Z") });
  await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T16:15:00Z") });
  assert.equal(n, 4);   // 2 groups x 2 attempts
});

test("closing prices: next morning, free calls, only finished games, regulation markets only", async () => {
  const db = fakeDb();
  await db.doc("_internal/hockeyOddsSetup").set({ tournaments: { NHL: 234 }, participantsAt: "x", marketsAt: "x" });
  const fixtures = [
    { fixtureId: "f1", startTime: "2026-12-19T16:30:00Z", bookmakerOdds: { "betano.pt": {} } },
    { fixtureId: "f2", startTime: "2026-12-19T17:00:00Z", bookmakerOdds: {} },   // no Betano: skipped
  ];
  await db.doc("hockeyOddsSnapshots/2026-12-19").set({ takenAt: "x", gzip: zlib.gzipSync(Buffer.from(JSON.stringify(fixtures))) });
  const calls = [];
  const history = { fixtureId: "f1", bookmakers: { "betano.pt": { markets: { 153: { outcomes: {} }, 1526: { outcomes: {} }, 999: { outcomes: {} } } } } };
  const fetchImpl = async (url) => { calls.push(url.pathname); return { ok: true, text: async () => JSON.stringify(history) }; };
  let reserved = 0;
  const base = { db, reserve: async (n) => { reserved += n; }, getApiKey: () => "k", fetchImpl, serverTimestamp: () => "ts" };
  const r = await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-20T07:00:00Z") });
  assert.equal(r.closing, 1); assert.equal(reserved, 0); assert.deepEqual(calls, ["/v4/historical-odds"]);
  const kept = JSON.parse(zlib.gunzipSync(db.docs.get("hockeyClosing/f1").gzip).toString());
  assert.deepEqual(Object.keys(kept.markets).sort(), ["1526", "153"]);
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-20T07:15:00Z") })).closing, 0);   // already stored
  assert.deepEqual(Object.keys(GROUPS), ["A", "B"]);
  assert.equal(slimHistory({ nothing: 1 }, "betano.pt"), null);
});
