"use strict";
// NBA-31 — start the GitHub daily run (nba-betting-data, daily.yml) right after a Betano
// snapshot is saved, because GitHub's own schedule drops or delays runs. Free: one GitHub API
// call per snapshot, at most 2 a day. The token is a fine-grained GitHub token limited to
// Actions: write on nba-betting-data; it is never logged or returned.

const DISPATCH_URL = "https://api.github.com/repos/GOZAO123/nba-betting-data/actions/workflows/daily.yml/dispatches";
// Hockey Tracker (19 Dec 2026): the hockey run (hockey.yml) is started the same way, because
// GitHub's schedule delayed it by hours. Same token (Actions: write on nba-betting-data).
const HOCKEY_DISPATCH_URL = "https://api.github.com/repos/GOZAO123/nba-betting-data/actions/workflows/hockey.yml/dispatches";

async function startDailyRun(options) {
  return startWorkflowRun({ ...options, url: DISPATCH_URL });
}

async function startHockeyRun(options) {
  return startWorkflowRun({ ...options, url: HOCKEY_DISPATCH_URL });
}

// Never throws: a failed start only means the GitHub schedule picks the work up later.
async function startWorkflowRun({ fetchImpl, token, url, timeoutMs = 10000 }) {
  if (!token) return { ok: false, reason: "missing token" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "nba-betting-tracker-functions",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ ref: "main" }),
      signal: controller.signal
    });
    // GitHub answers 204 No Content when the run is queued.
    return response.status === 204 ? { ok: true, status: 204 } : { ok: false, status: response.status };
  } catch (error) {
    return { ok: false, reason: error?.name === "AbortError" ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { DISPATCH_URL, HOCKEY_DISPATCH_URL, startDailyRun, startHockeyRun };
