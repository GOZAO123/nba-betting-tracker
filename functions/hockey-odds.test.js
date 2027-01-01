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

test("daily window is 12:00 to 12:40 Lisbon, every day", () => {
  assert.equal(inWindow(Date.parse("2026-12-18T11:59:00Z")), false);
  assert.equal(inWindow(Date.parse("2026-12-18T12:00:00Z")), true);    // Friday
  assert.equal(inWindow(Date.parse("2026-12-19T12:30:00Z")), true);    // Saturday
  assert.equal(inWindow(Date.parse("2026-12-19T12:40:00Z")), false);
  assert.equal(inWindow(Date.parse("2026-12-18T15:45:00Z")), false);
  assert.equal(inWindow(Date.parse("2027-04-08T11:10:00Z")), true);    // 12:10 Lisbon summer time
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
  const morning = Date.parse("2026-12-18T09:00:00Z");
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning })).setup, "tournaments");
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning + 9e5 })).setup, "participants");
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning + 18e5 })).setup, "markets");
  assert.deepEqual(db.docs.get("_internal/hockeyOddsSetup").tournaments, { NHL: 234, Liiga: 11, DEL: 21 });
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: morning + 27e5 })).ran, false);   // outside the window: nothing
  const r = await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T12:05:00Z") });
  assert.equal(r.A.fixtures, 1); assert.equal(r.B.fixtures, 1);
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T12:20:00Z") })).ran, false);   // once a day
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
  await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T12:05:00Z") });
  await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T12:20:00Z") });
  await runHockeyOddsTick({ ...base, nowMs: Date.parse("2026-12-18T12:35:00Z") });
  assert.equal(n, 4);   // 2 groups x 2 attempts
});

test("closing prices: next morning, free calls, only finished games, regulation markets only", async () => {
  const db = fakeDb();
  await db.doc("_internal/hockeyOddsSetup").set({ tournaments: { NHL: 234 }, participantsAt: "x", marketsAt: "x" });
  const fixtures = [
    { fixtureId: "f1", startTime: "2026-12-19T16:30:00Z", bookmakerOdds: { "betano.pt": {} } },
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

test("closing: games without Betano at 12:00 get a history and a labelled fill from before the snapshot; older slates are caught up", async () => {
  const { priceAt } = require("./hockey-odds");
  const db = fakeDb();
  await db.doc("_internal/hockeyOddsSetup").set({ tournaments: { DEL: 225 }, participantsAt: "x", marketsAt: "x" });
  const gz = (x) => zlib.gzipSync(Buffer.from(JSON.stringify(x)));
  await db.doc("hockeyOddsSnapshots/2026-12-29").set({ takenAt: "2026-12-29T12:00:05Z", gzip: gz([{ fixtureId: "m1", startTime: "2026-12-29T18:30:00Z", bookmakerOdds: {} }]) });
  const pl = (...rows) => ({ players: { 0: rows.map(([createdAt, price]) => ({ createdAt, price, active: true })) } });
  const history = { fixtureId: "m1", bookmakers: { "betano.pt": { markets: { 153: { outcomes: { 153: pl(["2026-12-28T09:00:00Z", 2.2], ["2026-12-29T11:40:00Z", 2.1], ["2026-12-29T13:00:00Z", 1.9]) } } } } } };
  const calls = [];
  const fetchImpl = async (url) => { calls.push(url.searchParams.get("fixtureId")); return { ok: true, text: async () => JSON.stringify(history) }; };
  const base = { db, reserve: async () => { throw new Error("no quota calls"); }, getApiKey: () => "k", fetchImpl, serverTimestamp: () => "ts" };
  const r = await runHockeyOddsTick({ ...base, nowMs: Date.parse("2027-01-02T07:00:00Z") });   // 4 days later
  assert.equal(r.closing, 1); assert.deepEqual(calls, ["m1"]);
  const doc = db.docs.get("hockeyClosing/m1");
  assert.equal(doc.missingAtSnapshot, true); assert.equal(doc.stored, true);
  assert.deepEqual(doc.fillAtSnapshot, { 153: { 153: { price: 2.1, createdAt: "2026-12-29T11:40:00Z" } } });
  assert.equal(priceAt({ markets: {} }, "2026-12-29T12:00:00Z"), null);
  assert.equal((await runHockeyOddsTick({ ...base, nowMs: Date.parse("2027-01-02T07:15:00Z") })).closing, 0);
});

test("hockey run: started once per daily slot, and right after a saved snapshot", async () => {
  const { maybeStartHockeyRun, RUN_SLOTS } = require("./hockey-odds");
  const db = fakeDb();
  let starts = 0;
  const startRun = async () => { starts++; return { ok: true, status: 204 }; };
  assert.deepEqual(RUN_SLOTS, [390, 765, 1350]);
  assert.equal((await maybeStartHockeyRun({ db, nowMs: Date.parse("2026-12-19T06:20:00Z"), startRun })).started, false);   // before 06:30
  assert.equal((await maybeStartHockeyRun({ db, nowMs: Date.parse("2026-12-19T06:30:00Z"), startRun })).started, true);
  assert.equal((await maybeStartHockeyRun({ db, nowMs: Date.parse("2026-12-19T06:45:00Z"), startRun })).started, false);   // once
  assert.equal((await maybeStartHockeyRun({ db, nowMs: Date.parse("2026-12-19T22:31:00Z"), startRun })).started, true);
  assert.equal((await maybeStartHockeyRun({ db, nowMs: Date.parse("2026-12-20T06:30:00Z"), startRun })).started, true);    // next day
  assert.equal(starts, 3);
  // After a saved snapshot the run starts at once.
  await db.doc("_internal/hockeyOddsSetup").set({ tournaments: { NHL: 234 }, participantsAt: "x", marketsAt: "x" });
  const fetchImpl = async () => ({ ok: true, text: async () => JSON.stringify([{ fixtureId: "f" }]) });
  const r = await runHockeyOddsTick({ db, nowMs: Date.parse("2026-12-19T12:05:00Z"), reserve: async () => {}, getApiKey: () => "k", fetchImpl, serverTimestamp: () => "ts", startRun });
  assert.equal(r.runStarted, true); assert.equal(starts, 4);
});
