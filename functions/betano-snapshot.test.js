"use strict";
// SYNTHETIC data only: no real OddsPapi request, key or Firestore is used.
const test = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("node:zlib");
const { slateDay, dueSnapshot, scheduleDue, slateFixtures, runSnapshotTick, fetchBetanoOdds, PRE_GAME, ACTIVE_SCHEDULE } = require("./betano-snapshot");
const dueSnapshotOld = (day, nowMs) => dueSnapshot(day, nowMs, PRE_GAME);
const { slateStarts } = require("./espn-schedule");

const at = iso => Date.parse(iso);

test("slate days run 06:00 to 06:00 Lisbon, in winter and summer time", () => {
  assert.equal(slateDay(at("2026-12-08T05:59:00Z")), "2026-12-07");
  assert.equal(slateDay(at("2026-12-08T06:00:00Z")), "2026-12-08");
  assert.equal(slateDay(at("2026-12-09T02:30:00Z")), "2026-12-08");
  assert.equal(slateDay(at("2027-04-10T04:59:00Z")), "2027-04-09");   // 05:59 Lisbon (UTC+1)
  assert.equal(slateDay(at("2027-04-10T05:00:00Z")), "2027-04-10");   // 06:00 Lisbon
});

test("four pre-game snapshots: 2h30, 1h30, 45 and 15 minutes before the first tip-off, at most 2 attempts each", () => {
  const day = { firstTipoff: "2026-12-09T00:00:00.000Z" };
  assert.equal(dueSnapshotOld({}, at("2026-12-08T22:00:00Z")), null);                  // no tip-off known: nothing
  assert.equal(dueSnapshotOld(day, at("2026-12-08T11:00:00Z")), null);                 // no morning snapshot any more
  assert.equal(dueSnapshotOld(day, at("2026-12-08T21:29:00Z")), null);
  assert.equal(dueSnapshotOld(day, at("2026-12-08T21:30:00Z")), "early");
  assert.equal(dueSnapshotOld(day, at("2026-12-08T22:30:00Z")), "mid");
  assert.equal(dueSnapshotOld(day, at("2026-12-08T23:15:00Z")), "final");
  assert.equal(dueSnapshotOld(day, at("2026-12-08T23:45:00Z")), "closing");
  assert.equal(dueSnapshotOld(day, at("2026-12-09T00:00:00Z")), null);                 // started: too late
  assert.equal(dueSnapshotOld({ ...day, earlyAt: "x" }, at("2026-12-08T22:15:00Z")), null);
  assert.equal(dueSnapshotOld({ ...day, attempts: { early: 2 } }, at("2026-12-08T22:15:00Z")), null);
  // A missed window is skipped, never taken late inside the next one.
  assert.equal(dueSnapshotOld(day, at("2026-12-08T22:45:00Z")), "mid");
  assert.equal(dueSnapshotOld({ ...day, midAt: "x" }, at("2026-12-08T23:00:00Z")), null);
});

test("ESPN's schedule is asked only while no tip-off is stored, at most hourly", () => {
  assert.equal(scheduleDue(null, at("2026-12-08T07:00:00Z")), true);
  assert.equal(scheduleDue({ firstTipoff: "2026-12-09T00:00:00Z" }, at("2026-12-08T07:00:00Z")), false);
  assert.equal(scheduleDue({ scheduleCheckedAt: "2026-12-08T07:00:00.000Z" }, at("2026-12-08T07:45:00Z")), false);
  assert.equal(scheduleDue({ scheduleCheckedAt: "2026-12-08T07:00:00.000Z" }, at("2026-12-08T08:00:00Z")), true);
  const board = { events: [{ date: "2026-12-09T02:30Z" }, { date: "2026-12-09T00:00Z" }, { date: "2026-12-09T12:00Z" }, { date: "x" }, {}] };
  assert.deepEqual(slateStarts(board, "2026-12-08", slateDay), ["2026-12-09T00:00:00.000Z", "2026-12-09T02:30:00.000Z"]);
});

test("slate fixtures exclude games of the next slate day", () => {
  const lines = [
    { fixtureId: "b", startTime: "2026-12-09T02:30:00.000Z", participants: [3, 4] },
    { fixtureId: "a", startTime: "2026-12-09T00:00:00.000Z", participants: [1, 2] },
    { fixtureId: "a", startTime: "2026-12-09T00:00:00.000Z", participants: [1, 2] },
    { fixtureId: "c", startTime: "2026-12-10T00:00:00.000Z", participants: [5, 6] }
  ];
  assert.deepEqual(slateFixtures(lines, "2026-12-08").map(f => f.fixtureId), ["a", "b"]);
});

// A minimal in-memory Firestore with the calls the tick uses.
function fakeDb() {
  const docs = new Map();
  const ref = (collection, id) => ({
    path: `${collection}/${id}`,
    async set(data, options) { write(this.path, data, options); }
  });
  const write = (path, data, options) => docs.set(path, options?.merge ? { ...(docs.get(path) ?? {}), ...data } : { ...data });
  return {
    docs,
    collection: name => ({ doc: id => ref(name, id) }),
    async runTransaction(fn) {
      return fn({
        get: async r => ({ exists: docs.has(r.path), data: () => docs.get(r.path) }),
        set: (r, data, options) => write(r.path, data, options)
      });
    },
    batch() {
      const ops = [];
      return { set: (r, data, options) => ops.push([r.path, data, options]), commit: async () => ops.forEach(op => write(...op)) };
    }
  };
}

const CATALOGUE = { fetchedAt: "2026-12-08T18:18:27Z", markets: {
  "900100": { market: "PTS", line: 24.5, sides: { 900100: "over", 900101: "under" } } } };
const player = price => ({ 777: { playerName: "Tester, Alpha", price, active: true, changedAt: "2026-12-08T10:00:00Z" } });
const ODDS = [{
  fixtureId: "fx1", statusId: 0, startTime: "2026-12-09T00:00:00.000Z", participant1Id: 1, participant2Id: 2,
  bookmakerOdds: { "betano.pt": { markets: { 900100: { outcomes: { 900100: { players: player(1.8) }, 900101: { players: player(1.95) } } },
    555: { outcomes: {} } } } }
}];

const ESPN = { injuries: [{ id: "1", injuries: [{ status: "Out", date: "2026-12-08T09:00Z",
  details: { fantasyStatus: { abbreviation: "OUT" } },
  athlete: { displayName: "Gamma Tester", links: [{ href: "https://www.espn.com/nba/player/_/id/123/gamma-tester" }],
    team: { abbreviation: "GS" } } }] }] };

const SCOREBOARD = { events: [{ date: "2026-12-09T02:30Z" }, { date: "2026-12-09T00:00Z" }] };

// The odds as OddsPapi sends them for one bookmaker: only that bookmaker's prices.
const oddsFor = bookmaker => ODDS.map(f => ({ ...f, bookmakerOdds: { [bookmaker]: f.bookmakerOdds["betano.pt"] } }));

// `books`: per bookmaker, a payload or { status } (default: the synthetic odds for any bookmaker).
function harness({ status = 200, key = "SYNTHETIC-KEY", budget = 6, espnFails = false, scoreboard = SCOREBOARD, books = {} } = {}) {
  const calls = [];
  const espnCalls = [];
  let reserved = 0;
  return {
    schedule: PRE_GAME,   // the four-snapshot plan, kept for these tests
    calls,
    espnCalls,
    db: fakeDb(),
    catalogue: CATALOGUE,
    serverTimestamp: () => "SERVER_TIME",
    getApiKey: () => key,
    reserve: async n => { if (reserved + n > budget) throw new Error("budget"); reserved += n; },
    fetchImpl: async url => {
      if (String(url).includes("espn.com") && String(url).includes("/scoreboard")) {
        espnCalls.push(String(url));
        return { ok: true, status: 200, json: async () => scoreboard };
      }
      if (String(url).includes("espn.com")) {
        if (espnFails) return { ok: false, status: 503 };
        return { ok: true, status: 200, json: async () => ESPN };
      }
      calls.push(url);
      const bookmaker = new URL(url).searchParams.get("bookmaker");
      const book = books[bookmaker];
      if (book && book.status) return { ok: false, status: book.status };
      const body = book === undefined ? JSON.stringify(oddsFor(bookmaker)) : typeof book === "string" ? book : JSON.stringify(book);
      return { ok: status === 200, status, text: async () => body };
    }
  };
}

test("the day's tip-off comes from ESPN, then each pre-game snapshot sends exactly one request and stores lines and raw data", async () => {
  const h = harness();
  // Morning: only ESPN's free schedule is read, no OddsPapi request.
  assert.equal((await runSnapshotTick({ ...h, nowMs: at("2026-12-08T07:00:00Z") })).ran, false);
  assert.equal(h.calls.length, 0);
  let day = h.db.docs.get("betanoSnapshotDays/2026-12-08");
  assert.equal(day.firstTipoff, "2026-12-09T00:00:00.000Z");
  assert.equal(day.games, 2);
  await runSnapshotTick({ ...h, nowMs: at("2026-12-08T11:00:00Z") });
  assert.equal(h.espnCalls.length, 1);                                               // stored: not asked again
  assert.match(h.espnCalls[0], /scoreboard\?dates=20261208$/);

  const result = await runSnapshotTick({ ...h, nowMs: at("2026-12-08T21:30:00Z") });
  assert.deepEqual(result, { slateDay: "2026-12-08", ran: true, kind: "early", bookmaker: "bwin.pt", fixtures: 1, lines: 1, unknownMarkets: 1, rawStored: true, injuries: 1 });
  assert.equal(h.calls.length, 1);
  const url = h.calls[0];
  assert.equal(url.origin + url.pathname, "https://api.oddspapi.io/v4/odds-by-tournaments");
  assert.equal(url.searchParams.get("tournamentIds"), "132");
  assert.equal(url.searchParams.get("bookmaker"), "bwin.pt");
  const snap = h.db.docs.get("betanoSnapshots/2026-12-08-early");
  assert.deepEqual(snap.lines, [{ f: "fx1", p: "777", n: "Alpha Tester", m: "PTS", l: 24.5, o: 1.8, u: 1.95, a: true, c: "2026-12-08T10:00:00Z" }]);
  assert.equal(snap.openLineCount, 1);
  assert.deepEqual(snap.injuries, [{ n: "Gamma Tester", t: "GSW", s: "out", e: "123", d: "2026-12-08T09:00Z" }]);
  assert.equal(snap.injuriesError, null);
  assert.deepEqual(JSON.parse(zlib.gunzipSync(h.db.docs.get("betanoSnapshotsRaw/2026-12-08-early").gzip)), oddsFor("bwin.pt"));
  assert.equal(snap.bookmaker, "bwin.pt");
  day = h.db.docs.get("betanoSnapshotDays/2026-12-08");
  assert.equal(day.firstTipoff, "2026-12-09T00:00:00.000Z");                           // a snapshot never changes it
  assert.equal(day.earlyAt, "2026-12-08T21:30:00.000Z");

  // Every 15 minutes until tip-off: exactly one request per snapshot, 4 in all.
  const kinds = [];
  for (let t = at("2026-12-08T21:45:00Z"); t <= at("2026-12-09T00:15:00Z"); t += 15 * 60000) {
    const r = await runSnapshotTick({ ...h, nowMs: t });
    if (r.ran) kinds.push(r.kind);
  }
  assert.deepEqual(kinds, ["mid", "final", "closing"]);
  assert.equal(h.calls.length, 4);
  for (const kind of ["mid", "final", "closing"]) assert.ok(h.db.docs.has(`betanoSnapshots/2026-12-08-${kind}`));
});

test("a day without games sends no OddsPapi request, and ESPN is asked again at most hourly", async () => {
  const h = harness({ scoreboard: { events: [] } });
  for (let t = at("2026-12-08T07:00:00Z"); t <= at("2026-12-09T04:00:00Z"); t += 15 * 60000) await runSnapshotTick({ ...h, nowMs: t });
  assert.equal(h.calls.length, 0);
  assert.equal(h.espnCalls.length, 22);                                              // 07:00 to 04:00, hourly
  assert.equal(h.db.docs.get("betanoSnapshotDays/2026-12-08").games, 0);
});

test("a failed request is retried once, then that snapshot is given up for the day", async () => {
  const h = harness({ status: 401 });
  const first = await runSnapshotTick({ ...h, nowMs: at("2026-12-08T21:30:00Z") });
  assert.equal(first.error, "HTTP 401");
  assert.equal((await runSnapshotTick({ ...h, nowMs: at("2026-12-08T21:45:00Z") })).error, "HTTP 401");
  assert.equal((await runSnapshotTick({ ...h, nowMs: at("2026-12-08T22:00:00Z") })).ran, false);
  assert.equal(h.calls.length, 2);
  assert.ok(!h.db.docs.has("betanoSnapshots/2026-12-08-early"));
  assert.equal(h.db.docs.get("betanoSnapshotDays/2026-12-08").lastError.reason, "HTTP 401");
});

test("no request is sent without a key or when the shared daily budget is used up", async () => {
  const noKey = harness({ key: "" });
  assert.equal((await runSnapshotTick({ ...noKey, nowMs: at("2026-12-08T21:30:00Z") })).error, "missing key");
  assert.equal(noKey.calls.length, 0);
  const spent = harness({ budget: 0 });
  await assert.rejects(runSnapshotTick({ ...spent, nowMs: at("2026-12-08T21:30:00Z") }), /budget/);
  assert.equal(spent.calls.length, 0);
});

test("errors never contain the request URL or key", async () => {
  const result = await fetchBetanoOdds({ apiKey: "SYNTHETIC-KEY", fetchImpl: async () => { throw new Error("boom https://x?apiKey=SYNTHETIC-KEY"); } });
  assert.deepEqual(result, { ok: false, status: null, reason: "network" });
});

test("an ESPN failure is recorded but never blocks the Betano snapshot", async () => {
  const h = harness({ espnFails: true });
  const result = await runSnapshotTick({ ...h, nowMs: at("2026-12-08T21:30:00Z") });
  assert.equal(result.lines, 1);
  assert.equal(result.injuries, null);
  assert.equal(h.db.docs.get("betanoSnapshots/2026-12-08-early").injuriesError, "HTTP 503");
});

test("the daily run is started only after a saved snapshot, and a failed start never undoes it", async () => {
  const h = harness();
  const started = [];
  const afterSnapshot = async info => { started.push(info); return { ok: true, status: 204 }; };
  const early = await runSnapshotTick({ ...h, afterSnapshot, nowMs: at("2026-12-08T21:30:00Z") });
  assert.equal(early.dailyRun, "started");
  assert.deepEqual(started, [{ slateDay: "2026-12-08", kind: "early" }]);
  assert.equal(h.db.docs.get("betanoSnapshotDays/2026-12-08").earlyDailyRun.ok, true);
  await runSnapshotTick({ ...h, afterSnapshot, nowMs: at("2026-12-08T21:45:00Z") });   // nothing due
  assert.equal(started.length, 1);

  const failing = harness({ status: 500 });
  const failed = await runSnapshotTick({ ...failing, afterSnapshot, nowMs: at("2026-12-08T21:30:00Z") });
  assert.equal(failed.error, "HTTP 500");
  assert.equal(started.length, 1);                                                     // no snapshot, no run

  const throwing = harness();
  const result = await runSnapshotTick({ ...throwing, afterSnapshot: async () => { throw new Error("x"); }, nowMs: at("2026-12-08T21:30:00Z") });
  assert.equal(result.dailyRun, "error");
  assert.ok(throwing.db.docs.has("betanoSnapshots/2026-12-08-early"));
  const refused = harness();
  const r403 = await runSnapshotTick({ ...refused, afterSnapshot: async () => ({ ok: false, status: 403 }), nowMs: at("2026-12-08T21:30:00Z") });
  assert.equal(r403.dailyRun, "HTTP 403");
});

test("injury statuses and team abbreviations are normalised", () => {
  const { parseEspnInjuries, normaliseStatus } = require("./espn-injuries");
  assert.equal(normaliseStatus({ status: "Out" }), "out");
  assert.equal(normaliseStatus({ status: "Day-To-Day", details: { fantasyStatus: { abbreviation: "GTD" } } }), "day-to-day");
  assert.equal(normaliseStatus({ status: "Questionable" }), "questionable");
  assert.equal(normaliseStatus({ status: "Doubtful" }), "doubtful");
  assert.equal(normaliseStatus({ status: "Active", details: { fantasyStatus: { abbreviation: "OFS" } } }), "out");
  assert.equal(normaliseStatus({}), "unknown");
  const rows = parseEspnInjuries(ESPN);
  assert.equal(rows[0].team, "GSW");
  assert.throws(() => parseEspnInjuries({}), /Unexpected/);
});

test("each file is read with the bookmaker it holds: bwin.pt now, betano.pt in older snapshots", () => {
  const { readBetanoLines, BOOKMAKER } = require("./betano-lines");
  assert.equal(BOOKMAKER, "bwin.pt");
  const bwin = ODDS.map(f => ({ ...f, bookmakerOdds: { "bwin.pt": f.bookmakerOdds["betano.pt"] } }));
  assert.equal(readBetanoLines(bwin, CATALOGUE).lines.length, 1);
  assert.equal(readBetanoLines(ODDS, CATALOGUE).lines.length, 1);                    // history stays readable
  assert.equal(readBetanoLines(ODDS, CATALOGUE, { bookmaker: "bwin.pt" }).lines.length, 0);
  const both = ODDS.map(f => ({ ...f, bookmakerOdds: { "betano.pt": {}, "bwin.pt": f.bookmakerOdds["betano.pt"] } }));
  assert.equal(readBetanoLines(both, CATALOGUE).lines.length, 1);                    // bwin.pt first
});

const bookmakerOf = url => new URL(url).searchParams.get("bookmaker");
async function runDay(h, extra = {}) {
  for (let t = at("2026-12-08T21:30:00Z"); t <= at("2026-12-09T00:15:00Z"); t += 15 * 60000) {
    await runSnapshotTick({ ...h, preferred: "betano.pt", ...extra, nowMs: t });
  }
  return h.calls.map(bookmakerOf);
}
const withTipoff = h => h.db.docs.set("betanoSnapshotDays/2026-12-08", { slateDay: "2026-12-08", firstTipoff: "2026-12-09T00:00:00.000Z", games: 2 });

test("NBA-42: Betano first; when it has lines, its response is the snapshot and the whole day is Betano (4 requests)", async () => {
  const h = harness();
  withTipoff(h);
  assert.deepEqual(await runDay(h), ["betano.pt", "betano.pt", "betano.pt", "betano.pt"]);
  const day = h.db.docs.get("betanoSnapshotDays/2026-12-08");
  assert.equal(day.bookmaker, "betano.pt");
  assert.deepEqual({ ...day.bookmakerWatch, responseBytes: typeof day.bookmakerWatch.responseBytes },
    { bookmaker: "betano.pt", at: "2026-12-08T21:30:00.000Z", ok: true, games: 1, openGames: 1, espnGames: 2, lines: 1, openLines: 1, responseBytes: "number", used: true });
  for (const kind of ["early", "mid", "final", "closing"]) {
    const snap = h.db.docs.get(`betanoSnapshots/2026-12-08-${kind}`);
    assert.equal(snap.bookmaker, "betano.pt");
    assert.equal(snap.openLineCount, 1);
  }
});

test("NBA-42: too few Betano games, an error or an unreadable response means bwin.pt for the whole day (5 requests)", async () => {
  // 1 game with lines out of 4 on ESPN's slate: below half.
  const few = harness();
  few.db.docs.set("betanoSnapshotDays/2026-12-08", { slateDay: "2026-12-08", firstTipoff: "2026-12-09T00:00:00.000Z", games: 4 });
  assert.deepEqual(await runDay(few), ["betano.pt", "bwin.pt", "bwin.pt", "bwin.pt", "bwin.pt"]);
  const day = few.db.docs.get("betanoSnapshotDays/2026-12-08");
  assert.equal(day.bookmaker, "bwin.pt");
  assert.equal(day.bookmakerWatch.used, false);
  assert.equal(day.bookmakerWatch.openGames, 1);
  assert.equal(few.db.docs.get("betanoSnapshots/2026-12-08-early").bookmaker, "bwin.pt");
  assert.ok(!few.db.docs.has("betanoSnapshots/2026-12-08-betano"));

  const empty = harness({ books: { "betano.pt": [] } });
  withTipoff(empty);
  assert.deepEqual(await runDay(empty), ["betano.pt", "bwin.pt", "bwin.pt", "bwin.pt", "bwin.pt"]);
  assert.equal(empty.db.docs.get("betanoSnapshotDays/2026-12-08").bookmakerWatch.openLines, 0);

  const down = harness({ books: { "betano.pt": { status: 503 } } });
  withTipoff(down);
  assert.deepEqual(await runDay(down), ["betano.pt", "bwin.pt", "bwin.pt", "bwin.pt", "bwin.pt"]);
  assert.equal(down.db.docs.get("betanoSnapshotDays/2026-12-08").bookmakerWatch.reason, "HTTP 503");

  // Unreadable: the size and the kind of problem are kept, never the text.
  const garbled = harness({ books: { "betano.pt": "<html>oops</html>" } });
  withTipoff(garbled);
  assert.deepEqual(await runDay(garbled), ["betano.pt", "bwin.pt", "bwin.pt", "bwin.pt", "bwin.pt"]);
  const watch = garbled.db.docs.get("betanoSnapshotDays/2026-12-08").bookmakerWatch;
  assert.deepEqual([watch.ok, watch.reason, watch.detail, watch.responseBytes], [false, "format", "not JSON", 17]);
  const odd = harness({ books: { "betano.pt": { message: "x", code: 1 } } });
  withTipoff(odd);
  await runDay(odd);
  assert.equal(odd.db.docs.get("betanoSnapshotDays/2026-12-08").bookmakerWatch.detail, "unexpected object (keys: message,code)");
  assert.match(odd.db.docs.get("betanoSnapshotDays/2026-12-08").bookmakerWatch.cause, /^Error: Unexpected odds format/);
});

test("NBA-42: a day that already had a snapshot before this rule stays on bwin.pt; the budget still applies", async () => {
  const h = harness();
  h.db.docs.set("betanoSnapshotDays/2026-12-08", { slateDay: "2026-12-08", firstTipoff: "2026-12-09T00:00:00.000Z", games: 2, earlyAt: "2026-12-08T21:30:00.000Z" });
  assert.deepEqual(await runDay(h), ["bwin.pt", "bwin.pt", "bwin.pt"]);

  // With 1 request left, the Betano check uses it; bwin.pt is then refused by the guard, never sent.
  const tight = harness({ budget: 1, books: { "betano.pt": [] } });
  withTipoff(tight);
  await assert.rejects(runSnapshotTick({ ...tight, preferred: "betano.pt", nowMs: at("2026-12-08T21:30:00Z") }));
  assert.deepEqual(tight.calls.map(bookmakerOf), ["betano.pt"]);
  assert.equal(tight.db.docs.get("betanoSnapshotDays/2026-12-08").bookmaker, "bwin.pt");

  // Without a preferred bookmaker the tick behaves as before: bwin.pt only.
  const plain = harness();
  withTipoff(plain);
  assert.deepEqual(await runDay(plain, { preferred: null }), ["bwin.pt", "bwin.pt", "bwin.pt", "bwin.pt"]);
});

test("NBA-42: half the games means at least half, rounded up, and at least one", () => {
  const { enoughGames } = require("./betano-snapshot");
  assert.equal(enoughGames(3, 5), true);
  assert.equal(enoughGames(2, 5), false);
  assert.equal(enoughGames(1, 2), true);
  assert.equal(enoughGames(0, 0), false);
  assert.equal(enoughGames(1, undefined), true);
});

test("NBA-47: games listed without odds are skipped, not a reason to drop the whole reply", async () => {
  const { readBetanoLines } = require("./betano-lines");
  const noOdds = { fixtureId: "fx2", statusId: 0, startTime: "2026-12-09T01:00:00.000Z", participant1Id: 3, participant2Id: 4 };
  const otherBook = { ...noOdds, fixtureId: "fx3", bookmakerOdds: { "bwin.pt": {} } };
  const reply = [...ODDS, noOdds, otherBook, null];
  assert.equal(readBetanoLines(reply, CATALOGUE, { bookmaker: "betano.pt" }).lines.length, 1);
  assert.equal(readBetanoLines(reply, CATALOGUE, { bookmaker: "bwin.pt" }).lines.length, 0);
  assert.equal(readBetanoLines(reply, CATALOGUE).lines.length, 1);

  // The day's Betano check reads it: 1 of 2 ESPN games has open lines, so Betano serves the day.
  const h = harness({ books: { "betano.pt": reply } });
  withTipoff(h);
  assert.deepEqual(await runDay(h), ["betano.pt", "betano.pt", "betano.pt", "betano.pt"]);
  const watch = h.db.docs.get("betanoSnapshotDays/2026-12-08").bookmakerWatch;
  assert.deepEqual([watch.ok, watch.used, watch.openGames, watch.espnGames], [true, true, 1, 2]);
});

test("owner, 24 Dec: one snapshot a day, 30 minutes before the first tip-off, retried once 15 minutes later", async () => {
  const day = { firstTipoff: "2026-12-09T00:00:00.000Z" };
  assert.deepEqual(ACTIVE_SCHEDULE.map(x => x.kind), ["closing"]);
  assert.equal(dueSnapshot(day, at("2026-12-08T21:30:00Z")), null);                 // no early board any more
  assert.equal(dueSnapshot(day, at("2026-12-08T23:29:00Z")), null);
  assert.equal(dueSnapshot(day, at("2026-12-08T23:30:00Z")), "closing");
  assert.equal(dueSnapshot({ ...day, attempts: { closing: 1 } }, at("2026-12-08T23:45:00Z")), "closing");
  assert.equal(dueSnapshot({ ...day, attempts: { closing: 2 } }, at("2026-12-08T23:45:00Z")), null);
  assert.equal(dueSnapshot(day, at("2026-12-09T00:00:00Z")), null);
  // A whole slate day sends exactly one request when Betano answers.
  const h = harness();
  delete h.schedule;
  for (let t = at("2026-12-08T07:00:00Z"); t <= at("2026-12-09T04:00:00Z"); t += 15 * 60000) await runSnapshotTick({ ...h, nowMs: t });
  assert.equal(h.calls.length, 1);
  assert.ok(h.db.docs.has("betanoSnapshots/2026-12-08-closing"));
});
