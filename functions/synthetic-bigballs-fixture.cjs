"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { createBigBallsTransport } = require("./bigballs-transport");

function syntheticNativeSource({ multi = false, now: clock = Date.now, seed = randomUUID(), anchor, playerCount = multi ? 4 : 1, rosterSizes, beforeResponse } = {}) {
  let phase = "scheduled";
  let clockFloor = clock();
  const now = () => Math.max(clockFloor, clock());
  const start = (anchor ?? now()) + 2 * 3_600_000;
  const date = time => new Date(time).toISOString().slice(0, 10);
  const season = new Date(start).getUTCFullYear() - 1;
  const id = name => createHash("sha256").update(seed + ":" + name).digest("hex").slice(0, 32)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  const stats = i => ({ points: 15 + i % 8, rebounds: 4 + i % 4, assists: 3 + i % 4,
    three_pointers_made: 1 + i % 3, minutes: 25 + i % 7 });
  const groups = Array.from({ length: rosterSizes?.length ?? (multi ? 2 : 1) }, (_, n) => {
    const teamId = id("home-" + n);
    const away = { id: id("away-" + n), name: "Synthetic Away " + n, short_name: "SY" + n };
    const fixture = (label, when) => {
      const match = id(label);
      return { id: match, match_id: match, season, sport: "basketball", league: "NBA",
        season_type: "Regular Season", game_date: date(when), time_precision: "timestamp", kickoff_utc: new Date(when).toISOString(),
        home: { id: teamId }, away, status: "finished" };
    };
    const upcoming = fixture("target-" + n, start + n * 4 * 3_600_000);
    const historical = Array.from({ length: 20 }, (_, i) => fixture("past-" + n + "-" + i, start - (i + 2) * 86_400_000));
    const players = Array.from({ length: rosterSizes?.[n] ?? playerCount }, (_, i) => ({
      id: id("player-" + n + "-" + i), name: "Synthetic athlete " + n + " " + i,
      team_id: teamId, sport: "basketball", league_name: "NBA"
    }));
    return { teamId, away, upcoming, historical, players };
  });
  const counts = new Map();
  const page = (data, limit, offset = 0) => ({ data, pagination: { total: data.length, limit, offset } });
  async function offlineFetch(raw) {
      const url = new URL(raw);
      const path = url.pathname;
      counts.set(raw, (counts.get(raw) ?? 0) + 1);
      const override = await beforeResponse?.(url);
      if (override) return override;
      let value;
      if (path === "/v1/matches" && url.searchParams.has("date")) {
        const status = phase === "conflict" ? "cancelled" : phase;
        value = page(groups.map(group => group.upcoming).filter(row => date(Date.parse(row.kickoff_utc)) === url.searchParams.get("date"))
          .map(row => ({ ...row, status, ...(phase === "conflict" ? { away: { id: id("conflict") } } : {}) })), 100);
      } else if (path === "/v1/players") {
        value = page(groups.find(group => group.teamId === url.searchParams.get("teamId"))?.players ?? [], 50,
          Number(url.searchParams.get("offset")));
      } else if (path.endsWith("/profile") || path.endsWith("/gamelog")) {
        const playerId = path.split("/")[3];
        const group = groups.find(item => item.players.some(player => player.id === playerId));
        if (path.endsWith("/profile")) value = { data: { id: playerId, current_team_id: group.teamId, sport: "basketball" } };
        else value = { data: group.historical.map((row, i) => {
          const line = stats(i);
          return { date: row.game_date, abbr: group.away.short_name, opponent: group.away.name, postseason: false,
            min_played: line.minutes, pts: line.points, reb: line.rebounds, ast: line.assists, fg3m: line.three_pointers_made };
        }) };
      } else if (path === "/v1/matches") {
        const group = groups.find(item => item.teamId === url.searchParams.get("team"));
        value = { ...page(group.historical, 200), meta: { source_precedence: { key: "canonical_game_id", rule: "synthetic fixture only" } } };
      } else if (path.endsWith("/box")) {
        const id = path.split("/")[4];
        const group = groups.find(item => item.upcoming.id === id || item.historical.some(row => row.id === id));
        const i = group.historical.findIndex(row => row.id === id);
        value = { data: { match_id: id, home: group.players.map(player => ({ player_id: player.id, team_id: group.teamId,
          name: player.name, ...stats(Math.max(i, 0)) })), away: [] },
        meta: { box_available: true, players_returned: group.players.length, players_unassigned: 0 } };
      } else throw new Error("Unrecognised synthetic profile");
      return new Response(JSON.stringify(value), { headers: {
        "content-type": "application/json", "bbs-version": "2026-11-09"
      } });
  }
  const transport = createBigBallsTransport({ datasetKind: "synthetic", now: () => now() - 500,
    offlineCredential: "offline-placeholder", offlineFetch });
  return { offlineFetch, now, start, playerId: groups[0].players[0].id, matchId: groups[0].upcoming.id, groups, counts, transport, phase(value) {
    phase = value;
    clockFloor = Math.max(clockFloor + 6 * 60_000, start + 3_600_000);
  } };
}

module.exports = { syntheticNativeSource };
