"use strict";
// ESPN NBA scoreboard (free, no key): the slate's first tip-off, for the pre-game Betano
// snapshots (NBA-40). One request per check; never sends anything to OddsPapi.

const ESPN_SCOREBOARD_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard";

// Start times (ISO, UTC, sorted) of a scoreboard's games that belong to `day` per `slateDayOf`.
function slateStarts(board, day, slateDayOf) {
  return (board?.events ?? [])
    .map(event => event?.date ?? event?.competitions?.[0]?.date)
    .filter(date => typeof date === "string" && Number.isFinite(Date.parse(date)))
    .map(date => new Date(Date.parse(date)).toISOString())
    .filter(iso => slateDayOf(Date.parse(iso)) === day)
    .sort();
}

// { ok, games, firstTipoff }: the earliest game of the slate day that has not started at
// `nowMs`, or null when the slate has no (more) games. US date = slate day.
async function fetchFirstTipoff({ fetchImpl, day, nowMs, slateDayOf, timeoutMs = 15000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${ESPN_SCOREBOARD_URL}?dates=${day.replace(/-/g, "")}`,
      { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) return { ok: false, status: response.status };
    const starts = slateStarts(await response.json(), day, slateDayOf);
    return { ok: true, games: starts.length, firstTipoff: starts.find(iso => Date.parse(iso) > nowMs) ?? null };
  } catch (error) {
    return { ok: false, status: null, reason: error?.name === "AbortError" ? "timeout" : "error" };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { ESPN_SCOREBOARD_URL, slateStarts, fetchFirstTipoff };
