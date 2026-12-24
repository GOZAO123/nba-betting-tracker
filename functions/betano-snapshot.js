"use strict";
// NBA-40 — four pre-game Betano snapshots a day (owner-approved 12 Dec 2026; replaces the
// NBA-19 morning + closing pair, because OddsPapi often has no Betano player props until
// later in the day). Timed from the slate's first tip-off, read from ESPN's free scoreboard:
//
//   early   2h30 before the first tip-off  (the first board: the decision)
//   mid     1h30 before
//   final   45 minutes before              (latest injury news)
//   closing 15 minutes before              (closing prices for tracking)
//
// Each snapshot has its own window (until the next one starts) and at most 2 attempts in it.
// Normally 4 OddsPapi requests a day (about 124 a month of the free 250); every request also
// goes through the shared 6-a-day guard, which fails closed. A day without NBA games needs
// no request at all. The slate day runs 06:00 to 06:00 Lisbon, matching the app's checklist.
//
// NBA-42 (owner, 16 Dec 2026): Betano first, bwin.pt as the automatic backup. The day's first
// snapshot asks the preferred bookmaker (betano.pt). If it has open two-sided player lines in
// at least half of the slate's games (ESPN's count), that response IS the snapshot and the
// whole slate day is Betano. Otherwise (too few lines, an error, or an unreadable response)
// the counts are kept as the day's bookmaker watch and the same tick asks bwin.pt, which then
// serves the whole day. One bookmaker per day keeps morning and closing prices comparable and
// the requests within the 6-a-day guard: 4 on a Betano day, 5 on a bwin.pt day.

const zlib = require("node:zlib");
const { BOOKMAKER, NBA_TOURNAMENT, readBetanoLines } = require("./betano-lines");
const { fetchEspnInjuries } = require("./espn-injuries");
const { fetchFirstTipoff } = require("./espn-schedule");

const PRE_GAME = Object.freeze([
  { kind: "early", minutes: 150 }, { kind: "mid", minutes: 90 },
  { kind: "final", minutes: 45 }, { kind: "closing", minutes: 15 }
]);
// Owner, 24 Dec 2026 (after the NBA-40 review): ONE snapshot a day, to free OddsPapi requests
// for NCAA basketball. It is taken 30 minutes before the first tip-off, so the tick 15 minutes
// later can retry once. It is the day's only board: decision and closing in one, so tracking
// has no separate closing price from this date. PRE_GAME (the four-snapshot plan) is kept for
// reference and tests.
const ACTIVE_SCHEDULE = Object.freeze([{ kind: "closing", minutes: 30 }]);
const SCHEDULE_RECHECK_MINUTES = 60;   // ESPN is asked again at most hourly while no tip-off is known
const MAX_ATTEMPTS_PER_KIND = 2;
const RAW_LIMIT_BYTES = 900 * 1024;   // a Firestore document holds at most 1 MiB

function lisbonParts(ms) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Lisbon", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(ms));
  const get = type => parts.find(part => part.type === type).value;
  return { date: `${get("year")}-${get("month")}-${get("day")}`, hour: Number(get("hour")), minute: Number(get("minute")) };
}

// The slate day of a moment: its Lisbon date, counting 00:00–05:59 as the previous day.
function slateDay(ms) {
  const { date, hour } = lisbonParts(ms);
  if (hour >= 6) return date;
  return lisbonParts(ms - 7 * 3600 * 1000).date;
}

// Which snapshot, if any, is due now. `day` is the stored record for the slate day.
function dueSnapshot(day, nowMs, schedule = ACTIVE_SCHEDULE) {
  const record = day ?? {};
  if (!record.firstTipoff) return null;
  const tip = Date.parse(record.firstTipoff);
  if (!Number.isFinite(tip)) return null;
  const attempts = record.attempts ?? {};
  for (let i = 0; i < schedule.length; i += 1) {
    const { kind, minutes } = schedule[i];
    const from = tip - minutes * 60000;
    const until = i + 1 < schedule.length ? tip - schedule[i + 1].minutes * 60000 : tip;
    if (nowMs >= from && nowMs < until) {
      return record[`${kind}At`] || (attempts[kind] ?? 0) >= MAX_ATTEMPTS_PER_KIND ? null : kind;
    }
  }
  return null;
}

// Does the day record need ESPN's schedule? Only while no tip-off is stored, at most hourly.
function scheduleDue(record, nowMs) {
  if (record?.firstTipoff) return false;
  const checked = Date.parse(record?.scheduleCheckedAt ?? "");
  return !Number.isFinite(checked) || nowMs - checked >= SCHEDULE_RECHECK_MINUTES * 60000;
}

// Games of a slate day that have not started, earliest first.
function slateFixtures(lines, day) {
  const byId = new Map();
  for (const line of lines) {
    if (slateDay(Date.parse(line.startTime)) !== day) continue;
    if (!byId.has(line.fixtureId)) {
      byId.set(line.fixtureId, { fixtureId: line.fixtureId, startTime: line.startTime, participants: line.participants });
    }
  }
  return [...byId.values()].sort((a, b) => a.startTime.localeCompare(b.startTime));
}

// Firestore keeps the decoded lines without repeating game details on every row.
function compactLine(line) {
  return {
    f: line.fixtureId, p: line.oddspapiPlayerId, n: line.playerName, m: line.market, l: line.line,
    o: line.over, u: line.under, a: line.active && line.marketActive, c: line.changedAt
  };
}

async function fetchBetanoOdds({ fetchImpl, apiKey, timeoutMs = 25000, bookmaker = BOOKMAKER }) {
  const url = new URL("https://api.oddspapi.io/v4/odds-by-tournaments");
  url.searchParams.set("tournamentIds", String(NBA_TOURNAMENT));
  url.searchParams.set("bookmaker", bookmaker);
  url.searchParams.set("oddsFormat", "decimal");
  url.searchParams.set("language", "en");
  url.searchParams.set("apiKey", apiKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { Accept: "application/json" } });
    // The URL holds the key: never log it, never put it in an error.
    if (!response.ok) return { ok: false, status: response.status };
    const text = await response.text();
    return { ok: true, status: response.status, text };
  } catch (error) {
    return { ok: false, status: null, reason: error?.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

const PREFERRED_MIN_SHARE = 0.5;   // NBA-42: the preferred bookmaker needs open lines in at least half of the slate's games

// How many of the slate's games have at least one open two-sided player line.
function openGames(lines, day) {
  const ids = new Set();
  for (const line of lines) {
    if (line.active && line.marketActive && line.twoSided && slateDay(Date.parse(line.startTime)) === day) ids.add(line.fixtureId);
  }
  return ids.size;
}

// Enough lines to use the preferred bookmaker for the day: open lines in at least half of the
// slate's games (ESPN's count; at least 1 game).
function enoughGames(open, espnGames) {
  const needed = Math.max(1, Math.ceil((Number.isFinite(espnGames) && espnGames > 0 ? espnGames : 1) * PREFERRED_MIN_SHARE));
  return open >= needed;
}

// NBA-42: read one bookmaker's response. Never throws: an unreadable response is reported
// with its size and the kind of error (never the text, the URL or the key).
function readResponse(fetched, catalogue, bookmaker, day) {
  if (!fetched.ok) return { ok: false, reason: fetched.status ? `HTTP ${fetched.status}` : fetched.reason };
  const responseBytes = Buffer.byteLength(fetched.text, "utf8");
  let payload;
  try { payload = JSON.parse(fetched.text); } catch {
    return { ok: false, reason: "format", detail: "not JSON", responseBytes };
  }
  try {
    const { lines, unknownMarketIds } = readBetanoLines(payload, catalogue, { bookmaker });
    const fixtures = Array.isArray(payload) ? payload : payload?.data ?? [];
    const games = fixtures.filter(f => f?.bookmakerOdds?.[bookmaker] && slateDay(Date.parse(f.startTime)) === day).length;
    return { ok: true, text: fetched.text, lines, unknownMarketIds, games, openGames: openGames(lines, day), responseBytes };
  } catch (error) {
    const shape = Array.isArray(payload) ? "array" : payload === null ? "null" : typeof payload;
    const keys = payload && typeof payload === "object" && !Array.isArray(payload) ? Object.keys(payload).slice(0, 5).join(",") : null;
    // NBA-47: the reader's own error (type and message, cut short), never the reply, URL or key.
    const cause = error ? `${error.name}: ${String(error.message).replace(/https?:\S+/g, "<url>")}`.slice(0, 120) : null;
    return { ok: false, reason: "format", detail: `unexpected ${shape}${keys ? ` (keys: ${keys})` : ""}`, cause, responseBytes };
  }
}

// One scheduled tick. Everything outside this file is passed in, so tests need no cloud.
async function runSnapshotTick({ db, nowMs, catalogue, reserve, getApiKey, fetchImpl, serverTimestamp, afterSnapshot = null, preferred = null, fallback = BOOKMAKER, schedule = ACTIVE_SCHEDULE }) {
  const day = slateDay(nowMs);
  const dayRef = db.collection("betanoSnapshotDays").doc(day);
  // The slate's first tip-off from ESPN (free), stored once found. No games: nothing to do.
  const stored = await db.runTransaction(async transaction => {
    const snap = await transaction.get(dayRef);
    return snap.exists ? snap.data() : null;
  });
  if (scheduleDue(stored, nowMs)) {
    const schedule = await fetchFirstTipoff({ fetchImpl, day, nowMs, slateDayOf: slateDay });
    const checkedAt = new Date(nowMs).toISOString();
    await dayRef.set(schedule.ok
      ? { slateDay: day, firstTipoff: schedule.firstTipoff, games: schedule.games, scheduleCheckedAt: checkedAt, scheduleError: null }
      : { slateDay: day, scheduleCheckedAt: checkedAt, scheduleError: schedule.status ? `HTTP ${schedule.status}` : schedule.reason },
    { merge: true });
  }
  // Claim the attempt in a transaction, so two overlapping ticks can't both call OddsPapi.
  const claim = await db.runTransaction(async transaction => {
    const snap = await transaction.get(dayRef);
    const record = snap.exists ? snap.data() : null;
    const due = dueSnapshot(record, nowMs, schedule);
    if (!due) return null;
    const attempts = { ...(record?.attempts ?? {}) };
    attempts[due] = (attempts[due] ?? 0) + 1;
    transaction.set(dayRef, { slateDay: day, attempts, updatedAt: serverTimestamp() }, { merge: true });
    return { due, record: record ?? {} };
  });
  if (!claim) return { slateDay: day, ran: false };
  const kind = claim.due;
  const record = claim.record;

  const apiKey = getApiKey();
  if (!apiKey) {
    await dayRef.set({ lastError: { kind, reason: "missing key", at: new Date(nowMs).toISOString() } }, { merge: true });
    return { slateDay: day, ran: false, kind, error: "missing key" };
  }
  const takenAt = new Date(nowMs).toISOString();
  // The day's bookmaker: fixed by the day's first decision. A day that already has a snapshot
  // from before this rule (no stored bookmaker) stays on the fallback.
  const earlier = PRE_GAME.some(p => record[`${p.kind}At`]);
  let bookmaker = record.bookmaker ?? (earlier || !preferred ? fallback : null);
  let read = null;
  if (!bookmaker) {
    await reserve(1);   // throws when the shared 6-a-day budget is used up: no request is sent
    const probe = readResponse(await fetchBetanoOdds({ fetchImpl, apiKey, bookmaker: preferred }), catalogue, preferred, day);
    const use = probe.ok && enoughGames(probe.openGames, record.games);
    const watch = probe.ok
      ? { bookmaker: preferred, at: takenAt, ok: true, games: probe.games, openGames: probe.openGames, espnGames: record.games ?? null,
        lines: probe.lines.length, openLines: probe.lines.filter(l => l.active && l.marketActive && l.twoSided).length,
        responseBytes: probe.responseBytes, used: use }
      : { bookmaker: preferred, at: takenAt, ok: false, reason: probe.reason, detail: probe.detail ?? null, cause: probe.cause ?? null, responseBytes: probe.responseBytes ?? null, used: false };
    bookmaker = use ? preferred : fallback;
    await dayRef.set({ bookmaker, bookmakerWatch: watch }, { merge: true });
    if (use) read = probe;
  }
  if (!read) {
    await reserve(1);   // throws when the shared 6-a-day budget is used up: no request is sent
    const fetched = await fetchBetanoOdds({ fetchImpl, apiKey, bookmaker });
    if (!fetched.ok) {
      const reason = fetched.status ? `HTTP ${fetched.status}` : fetched.reason;
      await dayRef.set({ lastError: { kind, reason, at: takenAt } }, { merge: true });
      return { slateDay: day, ran: true, kind, bookmaker, error: reason };
    }
    read = { fetched };
  }

  // The ESPN injury report as it stands now (free, no key). A failure here never blocks the
  // Betano snapshot: it is recorded as missing.
  const espn = await fetchEspnInjuries({ fetchImpl });
  const injuries = espn.ok
    ? espn.injuries.map(i => ({ n: i.name, t: i.team, s: i.status, e: i.espnAthleteId, d: i.date }))
    : null;

  let text;
  let lines;
  let unknownMarketIds;
  if (read.fetched) {
    text = read.fetched.text;
    ({ lines, unknownMarketIds } = readBetanoLines(JSON.parse(text), catalogue, { bookmaker }));
  } else {
    text = read.text;
    ({ lines, unknownMarketIds } = read);
  }
  const fixtures = slateFixtures(lines, day);
  const id = `${day}-${kind}`;
  const raw = zlib.gzipSync(Buffer.from(text, "utf8"));
  const rawStored = raw.length <= RAW_LIMIT_BYTES;
  const batch = db.batch();
  batch.set(db.collection("betanoSnapshots").doc(id), {
    schemaVersion: 1, slateDay: day, kind, takenAt, bookmaker, tournamentId: NBA_TOURNAMENT,
    catalogueFetchedAt: catalogue.fetchedAt ?? null, responseBytes: Buffer.byteLength(text, "utf8"),
    fixtures, lineCount: lines.length, openLineCount: lines.filter(line => line.active && line.marketActive && line.twoSided).length,
    unknownMarketIds: unknownMarketIds.slice(0, 200), unknownMarketCount: unknownMarketIds.length,
    lines: lines.map(compactLine), rawStored,
    injuries, injuriesError: espn.ok ? null : (espn.status ? `HTTP ${espn.status}` : espn.reason)
  });
  if (rawStored) batch.set(db.collection("betanoSnapshotsRaw").doc(id), { gzip: raw, takenAt });
  const update = { [`${kind}At`]: takenAt, [`${kind}Lines`]: lines.length, lastError: null };
  batch.set(dayRef, update, { merge: true });
  await batch.commit();
  const result = { slateDay: day, ran: true, kind, bookmaker, fixtures: fixtures.length, lines: lines.length, unknownMarkets: unknownMarketIds.length, rawStored, injuries: injuries ? injuries.length : null };
  // Only after the snapshot is safely saved: start the daily run (NBA-31). A failure here never
  // undoes the snapshot; the result is recorded on the day so it can be checked.
  if (afterSnapshot) {
    let started;
    try { started = await afterSnapshot({ slateDay: day, kind }); } catch { started = { ok: false, reason: "error" }; }
    const dailyRun = { ok: started?.ok === true, status: started?.status ?? null, reason: started?.reason ?? null, at: new Date(nowMs).toISOString() };
    await dayRef.set({ [`${kind}DailyRun`]: dailyRun }, { merge: true });
    result.dailyRun = dailyRun.ok ? "started" : (dailyRun.status ? `HTTP ${dailyRun.status}` : dailyRun.reason);
  }
  return result;
}

module.exports = {
  PRE_GAME, ACTIVE_SCHEDULE, SCHEDULE_RECHECK_MINUTES, MAX_ATTEMPTS_PER_KIND,
  lisbonParts, slateDay, dueSnapshot, scheduleDue, slateFixtures, compactLine, fetchBetanoOdds, runSnapshotTick,
  openGames, enoughGames, readResponse, PREFERRED_MIN_SHARE
};
