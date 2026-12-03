"use strict";

const { requestPath } = require("./bigballs-transport");
const hour = 3_600_000;
const day = 24 * hour;
const experimentalLines = Object.fromEntries(Object.entries({ PTS: 19.5, REB: 5.5, AST: 4.5, "3PT": 1.5,
  PR: 24.5, PA: 23.5, RA: 9.5, PRA: 29.5 }).map(([market, value]) => [market, { kind: "synthetic_research", value }]));
const dayOf = time => new Date(time).toISOString().slice(0, 10);

function createBigBallsActions({ mode, ownerUid, enabled, HttpsError, store, loadNative, replaySource,
  transport, now = Date.now, budgetNow = () => performance.now() }) {
  const datasetKind = mode === "prospective-test" ? "synthetic" : "genuine";
  const fail = (code, message) => { throw new HttpsError(code, message); };
  function action(handler) {
    return async request => {
      if (!request.auth) fail("unauthenticated", "Sign in first.");
      if (!ownerUid || request.auth.uid !== ownerUid || request.auth.token?.email_verified !== true) {
        fail("permission-denied", "Genuine research requires the verified demo owner.");
      }
      if (!enabled() || (mode === "retained-replay" ? !replaySource : !["prospective", "prospective-test"].includes(mode) || !transport)) {
        fail("failed-precondition", "Genuine research is disabled.");
      }
      if (!request.data || typeof request.data !== "object" || Array.isArray(request.data) || Object.keys(request.data).length) {
        fail("invalid-argument", "Genuine research does not accept evidence inputs.");
      }
      const stopAt = budgetNow() + 18_000;
      let dispatched = 0;
      const canStart = () => budgetNow() + 1_000 < stopAt && dispatched < 8;
      const get = (profile, ttl = 5 * 60_000) => store.acquire(profile, ttl, async (operation, token) => {
        dispatched++;
        return transport(operation, token);
      }, canStart);
      try {
        return await handler(await loadNative(), get, canStart);
      } catch (error) {
        if (error instanceof HttpsError) throw error;
        fail("data-loss", "Genuine evidence did not satisfy the native research contract.");
      }
    };
  }
  const analysisSummary = record => ({
    forecastSha256: record.sha256, startAt: record.value.target.scheduledStartAt,
    fixtureId: record.value.target.matchId, playerId: record.value.target.playerId,
    timing: "schedule_only", markets: Object.entries(record.value.projection.markets).map(([market, projection]) => ({
      market, projection: projection.projection,
      line: record.value.syntheticProbabilities.markets[market]?.line ?? null,
      probabilities: record.value.syntheticProbabilities.markets[market]?.models ?? {}
    }))
  });
  const reply = (status, data) => ({ status, datasetKind, mode, ...data });

  const analyze = action(async (native, get, canStart) => {
    if (mode === "retained-replay") {
      const fixture = await replaySource();
      const saved = await store.create(fixture.forecast.value, fixture.seal.value);
      return reply("ok", { newlyReconciled: Number(saved.inserted), forecasts: [analysisSummary(saved.record)] });
    }

    const admitted = now();
    const dates = [...new Set([dayOf(admitted), dayOf(admitted + 12 * hour)])];
    const claim = await store.claimDiscovery(dates.join(":"));
    if (!claim) return reply("partial", { forecasts: [], more: true, exclusions: [] });
    const resume = claim.cursor;
    let cursor = resume;
    const forecasts = [];
    const exclusions = [];
    let scanned = 0;
    let more = false;
    const valid = (raw, profile) => native.readProviderEvidence(raw, requestPath(profile), now(), datasetKind).payload;
    const listPage = (payload, limit, offset) => {
      const page = payload.pagination;
      if (!Array.isArray(payload.data) || !Number.isSafeInteger(page?.total) || page.offset !== offset ||
          page.limit !== limit || payload.data.length !== Math.max(0, Math.min(limit, page.total - offset)) ||
          (payload.meta?.has_more === true && page.total <= offset + limit) ||
          (page.has_more === true && page.total <= offset + limit)) {
        fail("data-loss", "Inconsistent provider pagination.");
      }
      return page.total > offset + limit;
    };
    try {
      scan: for (const date of dates) {
        if (resume?.position && date < resume.position.slice(0, 10)) continue;
        const profile = { type: "fixtures", date };
        const fixtureBytes = await get(profile);
        const slate = valid(fixtureBytes, profile);
        if (listPage(slate, 100, 0) || slate.data.length === 100) fail("data-loss", "Incomplete fixture evidence.");
        for (const game of [...slate.data].sort((a, b) => String(a?.match_id).localeCompare(String(b?.match_id)))) {
          const startAt = Date.parse(game?.kickoff_utc);
          if (game?.status !== "scheduled" || startAt - admitted > 12 * hour || startAt - admitted <= 600_000) continue;
          for (const teamId of [game.home?.id, game.away?.id].sort()) {
            for (let offset = 0; offset < 200; offset += 50) {
              const prefix = [date, game.match_id, teamId, String(offset).padStart(3, "0")].join("/") + "/";
              if (resume?.position && prefix + "~" < resume.position) continue;
              const rosterProfile = { type: "roster", teamId, offset };
              const roster = await get(rosterProfile, hour);
              const page = valid(roster, rosterProfile);
              const nextPage = listPage(page, 50, offset);
              for (const player of [...page.data].sort((a, b) => String(a?.id).localeCompare(String(b?.id)))) {
                if (player?.team_id !== teamId || player?.sport !== "basketball" || player?.league_name !== "NBA" ||
                    typeof player.name !== "string" || !player.name) continue;
                const position = prefix + player.id;
                if (resume && (position < resume.position || (position === resume.position && !resume.retry))) continue;
                if (!canStart() || scanned >= 12 || forecasts.length >= 4) { more = true; break scan; }
                const target = { matchId: game.match_id, playerId: player.id, teamId, homeTeamId: game.home.id,
                  awayTeamId: game.away.id, seasonStartingYear: game.season, gameDate: game.game_date,
                  scheduledStartAt: startAt, fixtureUtcDate: date };
                const key = game.match_id + ":" + player.id;
                const old = await store.get(key);
                cursor = { position, retry: 0 };
                if (old?.exclusion) exclusions.push({ key, reason: old.exclusion });
                if (old) continue;
                scanned++;
                try {
                  const membership = await get({ type: "profile", playerId: player.id });
                  const logProfile = { type: "history", playerId: player.id, season: game.season };
                  const log = await get(logProfile);
                  const rows = valid(log, logProfile).data;
                  if (rows.length !== 20 || rows.some(row => row?.postseason !== false || row.date >= game.game_date)) continue;
                  const listProfile = { type: "teamHistory", teamId, season: game.season };
                  const list = await get(listProfile, hour);
                  const matches = valid(list, listProfile);
                  if (listPage(matches, 200, 0) || matches.meta?.source_precedence?.key !== "canonical_game_id" ||
                      typeof matches.meta.source_precedence.rule !== "string") continue;
                  const boxes = new Map();
                  for (const row of rows) {
                    const join = matches.data.filter(match => match.game_date === row.date &&
                      (match.home?.id === teamId ? match.away : match.home)?.short_name === row.abbr);
                    if (join.length !== 1) break;
                    const id = join[0].match_id;
                    boxes.set(id, await get({ type: "box", matchId: id }, 24 * hour));
                  }
                  if (boxes.size !== 20) continue;
                  const value = native.finishNativeForecast({ target, fixtureBytes, profile: membership, roster,
                    player, log, list, boxes, now, lines: experimentalLines, datasetKind });
                  const saved = await store.create(value);
                  if (saved.record?.exclusion) exclusions.push({ key, reason: saved.record.exclusion });
                  if (saved.inserted) forecasts.push(analysisSummary(saved.record));
                } catch (error) {
                  if (["deadline-exceeded", "resource-exhausted", "aborted", "unavailable"].includes(error?.code)) {
                    // Resume bounded cold-history acquisitions, but rotate past
                    // players that stay blocked or hit the retry cap.
                    const retry = resume?.position === position ? resume.retry + 1 : 1;
                    if (error.code === "deadline-exceeded" && retry <= 4) cursor = { position, retry };
                    more = true;
                    break scan;
                  }
                  // Competing identities, incomplete coverage and late evidence abstain.
                }
              }
              if (!nextPage) break;
              if (offset === 150) more = true;
            }
          }
        }
      }
    } catch (error) {
      if (!["deadline-exceeded", "resource-exhausted", "aborted", "unavailable"].includes(error?.code)) throw error;
      more = true;
    } finally {
      await store.releaseDiscovery(claim.token, more ? cursor : null);
    }
    return reply(more || exclusions.length ? "partial" : forecasts.length ? "ok" : "empty", { forecasts, more, exclusions });
  });

  const review = action(async (native, get, canStart) => {
    const records = await store.due(now());
    const games = new Map();
    const unresolved = [];
    const exclusions = [];
    let newlyReconciled = 0;
    let interrupted = false;
    const replay = mode === "retained-replay" && records.length ? await replaySource() : null;
    for (const record of records) {
      if (!canStart()) { interrupted = true; break; }
      if (record.exclusion) {
        exclusions.push({ key: record.key, reason: record.exclusion });
        continue;
      }
      const { target } = record.value;
      const key = native.keyForForecast(target);
      try {
        if (replay && (replay.forecast.sha256 !== record.sha256 || replay.observation.qualification !== "schedule_only" ||
            replay.results.length !== 1)) fail("failed-precondition", "Retained result is not eligible for this replay.");
        if (!games.has(target.matchId)) {
          const lifecycle = replay?.lifecycle ?? await get({ type: "fixtures", date: target.fixtureUtcDate ?? dayOf(target.scheduledStartAt) });
          const state = native.deriveNativeOutcome({ forecast: record.value, preservedAt: record.preservedAt, lifecycle, asOf: now() });
          if (!replay && ["missing_box", "cancelled"].includes(state.status) &&
              !await store.observeTerminal(target.matchId, state)) {
            unresolved.push({ status: "conflicting_terminal_lifecycle", fixtureId: target.matchId, playerId: target.playerId });
            await store.defer(key, now() + 5 * 60_000);
            continue;
          }
          const box = state.status === "missing_box"
            ? replay?.box ?? await get({ type: "box", matchId: target.matchId })
            : null;
          games.set(target.matchId, { lifecycle, box });
        }
        const result = native.deriveNativeOutcome({ forecast: record.value, preservedAt: record.preservedAt,
          ...games.get(target.matchId), asOf: now() });
        if (["played", "explicit_dnp", "cancelled"].includes(result.status)) {
          const original = replay?.results[0];
          if (original) {
            const { contract, kind, datasetKind, revision, forecastSha256, previousSha256, ...originalEvidence } = original.value;
            const { isDeepStrictEqual } = require("node:util");
            if (!isDeepStrictEqual(result, originalEvidence)) fail("data-loss", "Retained outcome evidence differs.");
          }
          newlyReconciled += Number(await store.save(key, record.sha256, original?.value ?? result, original?.sha256));
        } else {
          unresolved.push({ status: result.status, fixtureId: target.matchId, playerId: target.playerId });
          await store.defer(key, now() + 5 * 60_000);
        }
      } catch (error) {
        if (["deadline-exceeded", "resource-exhausted", "aborted", "unavailable"].includes(error?.code)) {
          interrupted = true;
          break;
        }
        if (replay) throw error;
        unresolved.push({ status: "unresolved_evidence", fixtureId: target.matchId, playerId: target.playerId });
        await store.defer(key, now() + 5 * 60_000);
      }
    }
    const [results, pending] = await Promise.all([store.recent(), store.pending(now())]);
    const evaluation = results.length ? native.evaluateNativeObservations(results) : null;
    return reply(interrupted || pending.dueRemaining || pending.waiting || unresolved.length || exclusions.length ? "partial" : results.length ? "ok" : "empty", {
      newlyReconciled, alreadyReviewed: Math.max(0, results.length - newlyReconciled), pending, unresolved, exclusions,
      evaluation, outcomeFingerprints: results.map(row => row.outcomeSha256)
    });
  });
  return { analyze, review };
}

module.exports = { createBigBallsActions };
