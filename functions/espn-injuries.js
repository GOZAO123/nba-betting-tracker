"use strict";
// ESPN NBA injury report (free, no key): site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries
//
// Used for two things:
//   - the board: players listed out are skipped, and their teammates are forecast with the
//     model variant that knows who is missing;
//   - the record: each Betano snapshot keeps the report as it was at that moment, so later
//     evaluation only uses what was known before tip-off.

const ESPN_INJURIES_URL = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba/injuries";

// ESPN abbreviations that differ from NBA.com's.
const TEAM_ALIASES = Object.freeze({ GS: "GSW", NY: "NYK", NO: "NOP", SA: "SAS", UTAH: "UTA", WSH: "WAS" });

// "out" (will not play), "doubtful", "questionable", "day-to-day" or "unknown".
function normaliseStatus(injury) {
  const fantasy = String(injury?.details?.fantasyStatus?.abbreviation ?? "").toUpperCase();
  const text = String(injury?.status ?? injury?.type?.description ?? "").toLowerCase();
  if (fantasy === "OUT" || fantasy === "OFS" || text === "out" || text.startsWith("out ")) return "out";
  if (text.includes("doubtful")) return "doubtful";
  if (text.includes("questionable")) return "questionable";
  if (fantasy === "GTD" || text.includes("day-to-day")) return "day-to-day";
  return "unknown";
}

function parseEspnInjuries(payload) {
  const teams = payload?.injuries;
  if (!Array.isArray(teams)) throw new Error("Unexpected ESPN injuries format.");
  const rows = [];
  for (const team of teams) {
    for (const injury of team?.injuries ?? []) {
      const athlete = injury?.athlete ?? {};
      const espnAbbreviation = String(athlete.team?.abbreviation ?? "").toUpperCase();
      const name = String(athlete.displayName ?? "").trim();
      if (!name) continue;
      rows.push({
        espnAthleteId: athlete.links?.[0]?.href?.match(/\/id\/(\d+)/)?.[1] ?? null,
        name,
        team: TEAM_ALIASES[espnAbbreviation] ?? (espnAbbreviation || null),
        status: normaliseStatus(injury),
        statusText: String(injury.status ?? ""),
        date: injury.date ?? null,
        returnDate: injury.details?.returnDate ?? null
      });
    }
  }
  return rows.sort((a, b) => String(a.team).localeCompare(String(b.team)) || a.name.localeCompare(b.name));
}

async function fetchEspnInjuries({ fetchImpl, timeoutMs = 20000 }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(ESPN_INJURIES_URL, { signal: controller.signal, headers: { Accept: "application/json" } });
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, injuries: parseEspnInjuries(await response.json()) };
  } catch (error) {
    return { ok: false, status: null, reason: error?.name === "AbortError" ? "timeout" : "error" };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { ESPN_INJURIES_URL, TEAM_ALIASES, normaliseStatus, parseEspnInjuries, fetchEspnInjuries };
