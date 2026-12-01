"use strict";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const windowMs = 6 * hour;
const playerId = "demo-orbit";
const home = "demo-comets";
const away = "demo-drift";
const lines = Object.freeze({ PTS: 17.5, REB: 4.5, AST: 2.5, "3PT": 1.5, PR: 22.5, PA: 20.5, RA: 7.5, PRA: 25.5 });
const isoDay = time => new Date(time).toISOString().slice(0, 10);
const fixtureId = startAt => "demo-fixture-" + startAt;
const isTime = value => Number.isSafeInteger(value) && value >= 0;
const mockProject = "demo-nba-statistical-research";

function isMockResearchEnvironment(env) {
  const project = env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT;
  return env.FUNCTIONS_EMULATOR === "true" &&
    project === mockProject && (!env.GOOGLE_CLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT === project);
}

function createMockProvider() {
  return {
    fixtures({ utcDate }) {
      const start = Date.parse(utcDate + "T00:00:00Z");
      return Array.from({ length: 4 }, (_, index) => {
        const startAt = start + index * windowMs;
        return { datasetKind: "synthetic", id: fixtureId(startAt), startAt, status: "scheduled", season: 2027,
          phase: "regular", homeTeamId: home, awayTeamId: away, playerId, playerTeamId: home };
      });
    },
    history({ after, cutoff, limit }) {
      const yesterday = Math.floor(cutoff / day) - 1;
      const first = Math.max(yesterday - limit + 1, (after ?? 0) + 1);
      return Array.from({ length: Math.max(0, yesterday - first + 1) }, (_, index) => {
        const cursor = first + index;
        const id = "demo-history-" + cursor;
        const startAt = cursor * day;
        const finalAt = startAt + 2 * hour;
        return { cursor, row: {
          event: { id, startAt, finalAt, status: "final", season: 2027, phase: "regular",
            teamIds: [home, away], homeTeamId: home },
          result: { eventId: id, athleteId: playerId, teamId: home, status: "final", participation: "played",
            stats: { PTS: 14 + cursor % 7, REB: 3 + cursor % 4, AST: 2 + cursor % 3, "3PT": cursor % 4, MIN: 23 + cursor % 9 } },
          observation: { kind: "archived_snapshot", observedAt: finalAt + hour }
        } };
      });
    }
  };
}

function createMockForecastStore(capacity = 64) {
  const records = new Map();
  return {
    get: key => structuredClone(records.get(key)),
    hasCapacity: () => records.size < capacity,
    create(key, record) {
      if (records.has(key) || records.size >= capacity) return false;
      records.set(key, structuredClone(record));
      return true;
    }
  };
}

function createMockResearchAnalysis({
  HttpsError, ownerUid, enabled, loadRanker, provider = createMockProvider(), store = createMockForecastStore(),
  now = Date.now, tick = () => new Promise(resolve => setTimeout(resolve, 1))
}) {
  const pending = new Map();
  let fixtureCache;
  let historyCache;
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const pregame = (time, startAt) => startAt - time > 10 * minute && startAt - time <= 12 * hour;
  const sameFixture = (row, startAt) => row?.datasetKind === "synthetic" && row.id === fixtureId(startAt) &&
    row.status === "scheduled" && row.startAt === startAt && row.season === 2027 && row.phase === "regular" &&
    row.playerId === playerId && row.playerTeamId === home && row.homeTeamId === home && row.awayTeamId === away;

  async function run(key, startAt, admittedAt) {
    if (!store.hasCapacity()) fail("resource-exhausted", "The local mock forecast allowance is full.");
    const utcDate = isoDay(startAt);
    if (fixtureCache?.utcDate !== utcDate || admittedAt - fixtureCache.observedAt >= 5 * minute) {
      const rows = await provider.fixtures({ utcDate, limit: 8 });
      if (!Array.isArray(rows) || rows.length > 8 || rows.some(row =>
        !isTime(row?.startAt) || isoDay(row.startAt) !== utcDate || !sameFixture(row, row.startAt)) ||
        new Set(rows.map(row => row.id)).size !== rows.length) fail("data-loss", "Invalid mock fixture evidence.");
      fixtureCache = { utcDate, rows: structuredClone(rows), observedAt: now() };
    }
    const fixtureEvidence = fixtureCache;
    const fixture = fixtureEvidence.rows.find(row => row.id === fixtureId(startAt));
    if (!fixture) return { status: "empty", datasetKind: "synthetic" };

    const historyDay = Math.floor(admittedAt / day);
    if (historyCache?.historyDay !== historyDay || admittedAt - historyCache.observedAt >= minute) {
      const after = historyCache?.entries.at(-1)?.cursor ?? null;
      const batch = await provider.history({ playerId, after, cutoff: admittedAt, limit: 20 });
      const observedAt = now();
      if (!Array.isArray(batch) || batch.length > 20 || batch.some((entry, index) => {
        const { event, result, observation } = entry?.row ?? {};
        return !Number.isSafeInteger(entry?.cursor) || entry.cursor >= historyDay ||
          entry.cursor <= (index ? batch[index - 1].cursor : after ?? 0) ||
          event?.id !== "demo-history-" + entry.cursor || event.status !== "final" || event.season !== fixture.season ||
          event.phase !== fixture.phase || event.homeTeamId !== home || event.teamIds?.length !== 2 ||
          event.teamIds[0] !== home || event.teamIds[1] !== away || result?.eventId !== event.id ||
          result.athleteId !== playerId || result.teamId !== home || result.status !== "final" || result.participation !== "played" ||
          event.startAt !== entry.cursor * day || !isTime(event.finalAt) || event.finalAt <= event.startAt ||
          observation?.kind !== "archived_snapshot" || !isTime(observation.observedAt) ||
          observation.observedAt < event.finalAt || observation.observedAt >= admittedAt ||
          !["PTS", "REB", "AST", "3PT", "MIN"].every(stat => Number.isSafeInteger(result.stats?.[stat]) && result.stats[stat] >= 0) ||
          result.stats.MIN < 1 || result.stats.MIN > 60;
      })) fail("data-loss", "Invalid mock historical evidence.");
      historyCache = { entries: [...(historyCache?.entries ?? []), ...structuredClone(batch)].slice(-20), historyDay, observedAt };
    }
    const historicalEvidence = historyCache;
    if (historicalEvidence.entries.length < 20 || historicalEvidence.entries.at(-1).cursor !== historyDay - 1) {
      return { status: "insufficient", datasetKind: "synthetic" };
    }
    const rank = await loadRanker();
    const latestObservation = Math.max(fixtureEvidence.observedAt, historicalEvidence.observedAt);
    if (now() === latestObservation) await tick();
    const cutoff = now();
    const deadline = Math.min(startAt - 10 * minute, fixtureEvidence.observedAt + 6 * hour, historicalEvidence.observedAt + 24 * hour);
    if (!pregame(cutoff, startAt) || cutoff <= latestObservation || cutoff >= deadline) {
      fail("failed-precondition", "Mock forecast pregame window or evidence freshness closed.");
    }
    const target = { eventId: fixture.id, athleteId: playerId, teamId: home, opponentId: away,
      season: fixture.season, phase: fixture.phase, startAt, cutoff };
    const input = {
      schemaVersion: 1, reportCutoff: cutoff, datasetKind: "synthetic",
      historyByAthlete: { [playerId]: historicalEvidence.entries.map(entry => entry.row) },
      candidates: Object.entries(lines).map(([market, value]) => ({
        observationId: fixture.id + "-" + market, target, targetEvidence: { ...target, sourceRef: "mock-fixture" },
        market, evidenceMode: "strict_point_in_time", line: { value, kind: "synthetic_research" }
      }))
    };
    const rows = rank(input).groups.flatMap(group => group.observations).sort((a, b) => a.market.localeCompare(b.market));
    if (rows.length !== 8 || rows.some(row => row.datasetKind !== "synthetic" ||
        row.line?.kind !== "synthetic_research" || row.history?.validSampleSize !== 20 || !row.pointProjection?.eligible)) {
      return { status: "insufficient", datasetKind: "synthetic" };
    }
    const preservedAt = now();
    if (preservedAt < cutoff || preservedAt >= deadline) fail("failed-precondition", "Mock forecast preservation window closed.");
    const output = {
      status: "ok", id: key, datasetKind: "synthetic", fixture: { ...fixture, label: "Demo Comets vs Demo Drift" },
      playerLabel: "Jordan Orbit · synthetic", cutoff, preservedAt, timing: "schedule_only",
      participation: "conditional_on_playing",
      freshness: { fixtureObservedAt: fixtureEvidence.observedAt, historyObservedAt: historicalEvidence.observedAt,
        deadline, upstreamFreshness: "mock_only" },
      rows
    };
    if (!store.create(key, { datasetKind: "synthetic", input, output })) {
      const existing = store.get(key);
      if (existing) return existing.output;
      fail("resource-exhausted", "The local mock forecast allowance is full.");
    }
    return structuredClone(output);
  }

  return async request => {
    if (!request.auth) fail("unauthenticated", "Sign in first.");
    if (!ownerUid || request.auth.uid !== ownerUid || request.auth.token?.email_verified !== true) {
      fail("permission-denied", "Mock research requires the verified demo owner.");
    }
    if (!enabled()) fail("failed-precondition", "Mock research is disabled.");
    if (!request.data || typeof request.data !== "object" || Array.isArray(request.data) ||
        Object.keys(request.data).length !== 1 || !Object.hasOwn(request.data, "playerId") || request.data.playerId !== playerId) {
      fail("invalid-argument", "Select the supported mock player.");
    }
    const admittedAt = now();
    const startAt = (Math.floor(admittedAt / windowMs) + 1) * windowMs;
    if (!pregame(admittedAt, startAt)) return { status: "empty", datasetKind: "synthetic" };
    const key = "synthetic:" + fixtureId(startAt) + ":" + playerId;
    const existing = store.get(key);
    if (existing) return existing.output;
    if (!pending.has(key)) {
      const operation = run(key, startAt, admittedAt).finally(() => pending.delete(key));
      pending.set(key, operation);
    }
    return structuredClone(await pending.get(key));
  };
}

module.exports = { createMockForecastStore, createMockProvider, createMockResearchAnalysis, isMockResearchEnvironment };
