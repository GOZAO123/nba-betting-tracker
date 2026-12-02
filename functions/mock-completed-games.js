"use strict";

const { createHash } = require("node:crypto");

const markets = ["PTS", "REB", "AST", "3PT", "PR", "PA", "RA", "PRA"];
const probabilityModels = ["P0", "P1", "P2"];
const thresholds = { minPairs: 20, minGroupPairs: 20, minPlayers: 2, minTeams: 2 };
const minute = 60_000;
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isTime = value => Number.isSafeInteger(value) && value >= 0;

function createMockCompletionProvider() {
  return {
    lifecycle(fixture, asOf) {
      const finalAt = fixture.startAt + 120 * minute;
      const final = finalAt <= asOf;
      return { datasetKind: "synthetic", event: {
        id: fixture.id, startAt: fixture.startAt, season: fixture.season, phase: fixture.phase,
        teamIds: [fixture.homeTeamId, fixture.awayTeamId], homeTeamId: fixture.homeTeamId,
        status: final ? "final" : "scheduled", ...(final && { finalAt })
      } };
    },
    box(event) {
      return { datasetKind: "synthetic", event, players: [
        { eventId: event.id, athleteId: "demo-orbit", teamId: event.homeTeamId, status: "final",
          participation: "played", stats: { PTS: 19, REB: 6, AST: 3, "3PT": 2, MIN: 28 } },
        { eventId: event.id, athleteId: "demo-satellite", teamId: event.teamIds[1], status: "final",
          participation: "played", stats: { PTS: 12, REB: 4, AST: 2, "3PT": 1, MIN: 19 } }
      ] };
    }
  };
}

function fixtureMatches(event, fixture) {
  return event?.id === fixture.id && event.startAt === fixture.startAt &&
    event.season === fixture.season && event.phase === fixture.phase && event.homeTeamId === fixture.homeTeamId &&
    Array.isArray(event.teamIds) && event.teamIds.length === 2 &&
    event.teamIds[0] === fixture.homeTeamId && event.teamIds[1] === fixture.awayTeamId;
}

function forecastTarget(record, key) {
  const { fixture, rows, id, timing, cutoff, preservedAt } = record?.output ?? {};
  if (record?.datasetKind !== "synthetic" || record.input?.datasetKind !== "synthetic" ||
      record.output?.datasetKind !== "synthetic" || fixture?.datasetKind !== "synthetic" ||
      id !== key || timing !== "schedule_only" || fixture.id !== "demo-fixture-" + fixture.startAt ||
      key !== "synthetic:" + fixture.id + ":" + fixture.playerId ||
      !isTime(cutoff) || !isTime(preservedAt) || preservedAt < cutoff || preservedAt >= fixture.startAt ||
      !Array.isArray(rows) || rows.length !== markets.length || new Set(rows.map(row => row?.market)).size !== markets.length ||
      rows.some(row => row.datasetKind !== "synthetic" || !markets.includes(row.market) ||
        row.line?.kind !== "synthetic_research" || !Number.isInteger(row.line.value * 2) ||
        !Number.isFinite(row.line.value) || row.line.value < 0 ||
        row.target?.eventId !== fixture.id || row.target.athleteId !== fixture.playerId ||
        row.target.teamId !== fixture.playerTeamId || row.target.startAt !== fixture.startAt ||
        row.target.season !== fixture.season || row.target.phase !== fixture.phase || row.target.cutoff !== cutoff ||
        ![fixture.homeTeamId, fixture.awayTeamId].includes(row.target.teamId) ||
        ![fixture.homeTeamId, fixture.awayTeamId].includes(row.target.opponentId) ||
        row.target.teamId === row.target.opponentId)) return null;
  return { fixture, rows, target: rows[0].target };
}

function outcomeForBox(box, event, target, fixture, models) {
  if (!box) return { status: "missing_box" };
  if (box.datasetKind !== "synthetic" || !fixtureMatches(box.event, fixture) ||
      box.event.status !== "final" || box.event.finalAt !== event.finalAt) return { status: "identity_mismatch" };
  if (!Array.isArray(box.players) || box.players.length > 40) return { status: "invalid_box" };
  const matching = box.players.filter(row => row?.athleteId === target.athleteId);
  if (!matching.length) return { status: "missing_player" };
  if (matching.length !== 1) return { status: "conflicting_result" };
  const [player] = matching;
  const result = player.participation === "inactive" ? { ...player, participation: "dnp" } : player;
  const outcome = models.outcomeFor([{ event, result }], target, target.phase, event.teamIds);
  if (outcome.status !== "played") return outcome;
  const { MIN, PTS, "3PT": three } = result.stats ?? {};
  if (MIN == null) return { status: "unverified_participation" };
  if (!Number.isFinite(MIN) || MIN <= 0 || MIN > 70 ||
      (Number.isSafeInteger(PTS) && Number.isSafeInteger(three) && three > Math.floor(PTS / 3))) {
    return { status: "invalid_statistics" };
  }
  return outcome;
}

function evaluation(results, models) {
  const descriptive = Object.fromEntries(markets.map(market => {
    const rows = results.flatMap(result => result.markets.filter(row => row.market === market));
    const point = models.summarizeMarket(rows.map(row => ({ target: row.target, actual: row.actual,
      forecasts: { M3: { value: row.projection, reasons: row.projection === null ? ["unavailable"] : [] } }
    })), ["M3"], thresholds).models.M3;
    const probability = Object.fromEntries(["half_point", "integer"].map(type => [type,
      models.summarizeProbabilityStratum(rows.filter(row => row.lineType === type).map(row => ({
        target: row.target, observationId: row.forecastId + ":" + market, lineStatus: "eligible",
        archiveCoverageStatus: "unknown", actual: { ...row.actual, category: row.category },
        forecasts: row.probabilities, scores: row.scores
      })), probabilityModels, thresholds, type)]));
    return [market, { point, probability }];
  }));
  return {
    scheduleOnly: {
      distinctGames: new Set(results.map(row => row.fixtureId)).size,
      distinctPlayers: new Set(results.map(row => row.playerId)).size,
      forecasts: results.length,
      eligibleMarkets: results.flatMap(row => row.markets).filter(row => row.actual.status === "eligible").length,
      reportingFloors: thresholds, markets: descriptive
    },
    timingQualified: { distinctGames: 0, distinctPlayers: 0, forecasts: 0, eligibleMarkets: 0 }
  };
}

function createMockCompletedGames({ HttpsError, ownerUid, enabled, store, loadModels,
  provider = createMockCompletionProvider(), now = Date.now, budgetNow = () => performance.now() }) {
  const fail = (code, message) => { throw new HttpsError(code, message); };
  const receipt = cached => ({ provider: "mock", observedAt: cached.observedAt, sha256: digest(cached.value) });

  async function evidence(kind, fixture, load, canStart) {
    return store.acquire("completed:" + kind + ":" + fixture.id, cached => {
      const time = now();
      const ttl = cached.value?.event?.status === "final" && kind === "lifecycle" ? 24 * 60 * minute : 5 * minute;
      return isTime(cached.observedAt) && cached.observedAt <= time && time - cached.observedAt < ttl;
    }, async () => {
      let value;
      try {
        value = (await load()) ?? null;
      } catch {
        fail("unavailable", "Mock completed-game evidence could not be acquired.");
      }
      if (value !== null && value.datasetKind !== "synthetic") fail("data-loss", "Invalid mock evidence classification.");
      return { value, observedAt: now() };
    }, canStart);
  }

  return async request => {
    if (!request.auth) fail("unauthenticated", "Sign in first.");
    if (!ownerUid || request.auth.uid !== ownerUid || request.auth.token?.email_verified !== true) {
      fail("permission-denied", "Mock research requires the verified demo owner.");
    }
    if (!enabled()) fail("failed-precondition", "Mock completed-game review is disabled.");
    if (!request.data || typeof request.data !== "object" || Array.isArray(request.data) ||
        Object.keys(request.data).length !== 0) fail("invalid-argument", "Review does not accept evidence inputs.");

    const asOf = now();
    const stopAt = budgetNow() + 18_000;
    const canStart = () => stopAt - budgetNow() >= 1_000;
    const records = await store.reviewPending(asOf);
    let budgetExhausted = false;
    const models = await loadModels();
    const games = new Map();
    const results = new Map();
    let newlyReconciled = 0;
    async function readGame(fixture) {
      const lifecycle = await evidence("lifecycle", fixture, () => provider.lifecycle(fixture, asOf), canStart);
      const event = lifecycle.value?.event;
      if (lifecycle.value?.datasetKind !== "synthetic" || !fixtureMatches(event, fixture)) {
        return { status: "identity_mismatch" };
      }
      if (event.status === "cancelled" || event.status === "postponed") return { event, lifecycle, status: event.status };
      if (event.status !== "final") return { event, lifecycle, status: "incomplete" };
      if (!isTime(event.finalAt) || event.finalAt <= event.startAt || event.finalAt > lifecycle.observedAt) {
        return { event, lifecycle, status: "invalid_completion" };
      }
      const box = await evidence("box", fixture, () => provider.box(event), canStart);
      return { event, lifecycle, box };
    }

    for (const { key, record, fingerprint } of records) {
      if (!canStart()) {
        budgetExhausted = true;
        break;
      }
      const details = forecastTarget(record, key);
      if (!details) {
        // This read-only summary never exposes mismatched evidence or scores it.
        await store.deferReview(key, asOf + 5 * minute);
        results.set(key, { forecastId: key, status: "invalid_forecast", markets: [], persisted: false });
        continue;
      }
      const { fixture, rows, target } = details;
      if (!games.has(fixture.id)) {
        try {
          games.set(fixture.id, await readGame(fixture));
        } catch (error) {
          if (!(error instanceof HttpsError)) throw error;
          if (error.code === "deadline-exceeded") {
            budgetExhausted = true;
            break;
          }
          games.set(fixture.id, { status: "evidence_unavailable" });
        }
      }
      const game = games.get(fixture.id);
      const outcome = game.event && !fixtureMatches(game.event, fixture) ? { status: "identity_mismatch" }
        : game.status ? { status: game.status }
        : outcomeForBox(game.box.value, game.event, target, fixture, models);
      const result = {
        datasetKind: "synthetic", timing: "schedule_only", forecastId: key, forecastSha256: fingerprint,
        fixtureId: fixture.id, playerId: fixture.playerId, playerLabel: record.output.playerLabel,
        status: outcome.status,
        evidence: { ...(game.lifecycle && { lifecycle: receipt(game.lifecycle) }), ...(game.box && { box: receipt(game.box) }) },
        markets: rows.map(row => {
          const actual = models.marketOutcome(outcome, row.market);
          const projection = Number.isFinite(row.pointProjection?.projection) ? row.pointProjection.projection : null;
          const error = projection !== null && actual.value !== null ? projection - actual.value : null;
          const lineType = Number.isInteger(row.line.value) ? "integer" : "half_point";
          const category = actual.value === null ? null : actual.value > row.line.value ? "over"
            : actual.value < row.line.value ? "under" : "push";
          const probabilities = Object.fromEntries(probabilityModels.map(id => [id, {
            probabilities: row.probabilities?.[id]?.eligible ? row.probabilities[id].probabilities : null,
            reasons: row.probabilities?.[id]?.reasons ?? []
          }]));
          return { forecastId: key, target, market: row.market, actual, projection, error,
            absoluteError: error === null ? null : Math.abs(error), lineType, line: row.line.value, category, probabilities,
            scores: Object.fromEntries(probabilityModels.map(id => [id, category && probabilities[id].probabilities
              ? models.scoreProbability(probabilities[id].probabilities, category, lineType) : null])) };
        })
      };
      if (outcome.status === "played" && result.markets.some(row => row.actual.status !== "eligible")) {
        result.status = "partial_statistics";
      }
      if (["played", "dnp", "cancelled"].includes(result.status)) {
        const saved = await store.completeReview(key, fingerprint, result);
        newlyReconciled += Number(saved.created);
        results.set(key, { ...saved.result, persisted: true });
      } else {
        await store.deferReview(key, asOf + 5 * minute);
        results.set(key, { ...result, persisted: false });
      }
    }

    const [priorOutcomes, pending] = await Promise.all([store.recentOutcomes(), store.reviewQueueState(now())]);
    for (const prior of priorOutcomes) {
      if (!results.get(prior.forecastId)?.persisted) results.set(prior.forecastId, { ...prior, persisted: true });
    }
    const items = [...results.values()];
    const resolved = items.filter(item => item.persisted);
    const unresolved = items.length - resolved.length;
    return {
      status: pending.dueRemaining || pending.discoveryPending || budgetExhausted || (pending.waiting && resolved.length) ? "partial"
        : unresolved ? (resolved.length ? "partial" : "unresolved")
          : pending.waiting ? "waiting" : items.length ? "ok" : "empty",
      datasetKind: "synthetic", newlyReconciled, alreadyReviewed: resolved.length - newlyReconciled,
      unresolved, pending, budgetExhausted, items, evaluation: evaluation(items.filter(item => item.markets.length), models)
    };
  };
}

module.exports = { createMockCompletedGames, createMockCompletionProvider };
