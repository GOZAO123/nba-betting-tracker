"use strict";

const { isGenuineExecution } = require("./bigballs-genuine-authority");
const { requestPath } = require("./bigballs-transport");
const hour = 3_600_000;
const day = 24 * hour;
const experimentalLines = Object.fromEntries(Object.entries({ PTS: 19.5, REB: 5.5, AST: 4.5, "3PT": 1.5,
  PR: 24.5, PA: 23.5, RA: 9.5, PRA: 29.5 }).map(([market, value]) => [market, { kind: "synthetic_research", value }]));
const dayOf = time => new Date(time).toISOString().slice(0, 10);
const slates = time => [...new Set([dayOf(time), dayOf(time + 12 * hour)])];
const ttlFor = type => type === "box" ? day : ["roster", "teamHistory"].includes(type) ? hour : 5 * 60_000;
const eligible = (game, time) => game?.status === "scheduled" &&
  Date.parse(game.kickoff_utc) - time > 600_000 && Date.parse(game.kickoff_utc) - time <= 12 * hour;

function planHistoricalBoxes(rows, matches, teamId) {
  const profiles = new Map();
  for (const row of rows) {
    const joined = matches.filter(match => match.game_date === row.date &&
      (match.home?.id === teamId ? match.away : match.home)?.short_name === row.abbr);
    if (joined.length !== 1) return [];
    const profile = { type: "box", matchId: joined[0].match_id };
    profiles.set(requestPath(profile), profile);
  }
  return profiles.size === rows.length ? [...profiles.values()] : [];
}

function createBigBallsActions({ mode, ownerUid, enabled, HttpsError, store, loadNative, replaySource,
  transport, now = Date.now, budgetNow = () => performance.now(), authorityToken }) {
  const trusted = isGenuineExecution(authorityToken);
  const datasetKind = mode === "prospective-test" || (trusted && authorityToken.rehearsal) ? "synthetic" : "genuine";
  const fail = (code, message) => { throw new HttpsError(code, message); };
  function action(handler) {
    return async request => {
      if (trusted) fail("permission-denied", "Runtime scope cannot be invoked through a callable.");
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
      return execute(handler);
    };
  }
  async function execute(handler, allowed = () => true, offline = false) {
    const stopAt = budgetNow() + 18_000;
    let dispatched = 0;
    let cacheHits = 0;
    let evidenceReads = 0;
    const attempts = [];
    const canStart = () => allowed() && budgetNow() + 1_000 < stopAt && dispatched < 8;
    const get = async (profile, ttl = 5 * 60_000, ownsLease = () => true) => {
      if (offline && evidenceReads++ >= 256) fail("deadline-exceeded", "Offline evidence read bound reached.");
      const canAcquire = () => canStart() && ownsLease();
      let sent = false;
      const value = await store.acquire(profile, ttl, async (operation, token) => {
        if (!canAcquire()) fail("deadline-exceeded", "Research acquisition was stopped.");
        sent = true;
        dispatched++;
        return transport(operation, token);
      }, canAcquire, offline ? path => attempts.push(path) : undefined);
      if (!sent) cacheHits++;
      return value;
    };
    try {
      const result = await handler(await loadNative(), get, canStart);
      return offline ? { ...result, acquisition: { dispatchAttempts: dispatched, cacheHits, ...await store.attemptReport(attempts) } } : result;
    } catch (error) {
      if (error instanceof HttpsError) throw error;
      if (trusted && ["aborted", "permission-denied", "failed-precondition"].includes(error?.code)) {
        fail(error.code, "Trusted execution admission was interrupted.");
      }
      fail("data-loss", "Genuine evidence did not satisfy the native research contract.");
    }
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

  async function analyzeBatch(native, get, canStart, offline = false, allowed = () => true) {
    if (mode === "retained-replay") {
      const fixture = await replaySource();
      const saved = await store.create(fixture.forecast.value, fixture.seal.value);
      return reply("ok", { newlyReconciled: Number(saved.inserted), forecasts: [analysisSummary(saved.record)] });
    }

    const admitted = now();
    const dates = slates(admitted);
    const claim = await store.claimDiscovery(dates.join(":") + (offline ? ":offline" : ""));
    if (!claim) return reply("partial", { forecasts: [], more: true, exclusions: [] });
    const ownsLease = () => claim.until === undefined || now() < claim.until;
    const knownRequests = new Set();
    const acquire = (profile, ttl) => {
      knownRequests.add(requestPath(profile));
      return get(profile, ttl, ownsLease);
    };
    const resume = claim.cursor;
    let cursor = resume;
    const forecasts = [];
    const exclusions = [];
    let scanned = 0;
    let visited = 0;
    let more = false;
    let deferred = null;
    let deferredPlayers = 0;
    const unresolved = [];
    const fixtures = new Set();
    const discoverPage = async (profile, ttl) => {
      try {
        return await acquire(profile, ttl);
      } catch (error) {
        if (!offline || !["resource-exhausted", "unavailable"].includes(error?.code) &&
            error?.disposition !== "held_uncertain") throw error;
        deferred = error.disposition ?? error.code;
        return null;
      }
    };
    const valid = (raw, profile) => native.readProviderEvidence(raw, requestPath(profile), now(), datasetKind).payload;
    try {
      if (offline) await store.expireWork(claim.token);
      scan: for (const date of dates) {
        if (resume?.position && date < resume.position.slice(0, 10)) continue;
        const profile = { type: "fixtures", date };
        const fixtureBytes = await discoverPage(profile);
        if (!fixtureBytes) continue;
        const slate = valid(fixtureBytes, profile);
        if (listPage(slate, 100, 0) || slate.data.length === 100) fail("data-loss", "Incomplete fixture evidence.");
        for (const game of [...slate.data].sort((a, b) => (offline ? (Date.parse(a?.kickoff_utc) - Date.parse(b?.kickoff_utc)) : 0) ||
          String(a?.match_id).localeCompare(String(b?.match_id)))) {
          const startAt = Date.parse(game?.kickoff_utc);
          if (!eligible(game, admitted)) continue;
          fixtures.add(game.match_id);
          for (const teamId of [game.home?.id, game.away?.id].sort()) {
            for (let offset = 0; offset < 200; offset += 50) {
              const prefix = [date, ...(offline ? [String(startAt).padStart(16, "0")] : []), game.match_id, teamId, String(offset).padStart(3, "0")].join("/") + "/";
              if (resume?.position && prefix + "~" < resume.position) continue;
              const rosterProfile = { type: "roster", teamId, offset };
              const roster = await discoverPage(rosterProfile, hour);
              if (!roster) break;
              const page = valid(roster, rosterProfile);
              const nextPage = listPage(page, 50, offset);
              for (const player of [...page.data].sort((a, b) => String(a?.id).localeCompare(String(b?.id)))) {
                const position = prefix + player?.id;
                if (resume && (position < resume.position || (position === resume.position && !resume.retry))) continue;
                if (offline && visited++ >= 200) { more = true; break scan; }
                if (player?.team_id !== teamId || player?.sport !== "basketball" || player?.league_name !== "NBA" ||
                    typeof player.name !== "string" || !player.name) {
                  if (offline && typeof player?.id === "string" && /^[0-9a-f-]{36}$/.test(player.id)) {
                    await store.checkpoint(claim.token, game.match_id + ":" + player.id,
                      { state: "ineligible", reason: "roster_identity_ineligible", deadline: startAt - 600_000, nextEligibleAt: null });
                  }
                  if (offline) cursor = { position, retry: 0 };
                  continue;
                }
                const target = { matchId: game.match_id, playerId: player.id, teamId, homeTeamId: game.home.id,
                  awayTeamId: game.away.id, seasonStartingYear: game.season, gameDate: game.game_date,
                  scheduledStartAt: startAt, fixtureUtcDate: date };
                const key = game.match_id + ":" + player.id;
                const old = await store.get(key);
                if (old?.exclusion) exclusions.push({ key, reason: old.exclusion });
                const work = offline ? await store.getDisposition(key) : null;
                const checkpoint = async (state, reason, nextEligibleAt = null) => {
                  if (offline) await store.checkpoint(claim.token, key, {
                    state, reason, nextEligibleAt, deadline: startAt - 600_000
                  });
                };
                if (old) {
                  cursor = { position, retry: 0 };
                  if (offline && work?.state !== "completed") await checkpoint(old.exclusion ? "invalid" : "completed", old.exclusion ?? "preserved");
                  continue;
                }
                if (!canStart() || scanned >= 12 || forecasts.length >= 4) {
                  if (offline && !work && allowed() && ownsLease()) await checkpoint("queued", "batch_bound", now());
                  more = true;
                  break scan;
                }
                cursor = { position, retry: 0 };
                if (offline && startAt - now() <= 600_000) {
                  await checkpoint("expired", "forecast_window_closed");
                  continue;
                }
                if (work?.state === "held_uncertain" || work?.nextEligibleAt > now()) continue;
                scanned++;
                await checkpoint("in_progress", "admitted");
                try {
                  const identity = { type: "profile", playerId: player.id };
                  const membership = await acquire(identity);
                  if (offline) {
                    const member = valid(membership, identity).data;
                    if (member?.id !== player.id || member.current_team_id !== teamId || member.sport !== "basketball") {
                      await checkpoint("invalid", "membership_identity_mismatch", now() + 5 * 60_000);
                      unresolved.push({ key, reason: "membership_identity_mismatch" });
                      continue;
                    }
                  }
                  const logProfile = { type: "history", playerId: player.id, season: game.season };
                  const log = await acquire(logProfile);
                  const rows = valid(log, logProfile).data;
                  if (rows.length !== 20 || rows.some(row => row?.postseason !== false || row.date >= game.game_date)) {
                    await checkpoint("insufficient_evidence", "insufficient_history", now() + 5 * 60_000);
                    unresolved.push({ key, reason: "insufficient_history" });
                    continue;
                  }
                  const listProfile = { type: "teamHistory", teamId, season: game.season };
                  const list = await acquire(listProfile, hour);
                  const matches = valid(list, listProfile);
                  if (listPage(matches, 200, 0) || matches.meta?.source_precedence?.key !== "canonical_game_id" ||
                      typeof matches.meta.source_precedence.rule !== "string") {
                    await checkpoint("invalid", "invalid_team_history", now() + hour);
                    continue;
                  }
                  const profiles = planHistoricalBoxes(rows, matches.data, teamId);
                  if (!profiles.length) {
                    await checkpoint("invalid", "unresolved_historical_join", now() + hour);
                    unresolved.push({ key, reason: "unresolved_historical_join" });
                    continue;
                  }
                  for (const profile of profiles) knownRequests.add(requestPath(profile));
                  const boxes = new Map();
                  for (const profile of profiles) boxes.set(profile.matchId, await acquire(profile, 24 * hour));
                  const value = native.finishNativeForecast({ target, fixtureBytes, profile: membership, roster,
                    player, log, list, boxes, now, lines: experimentalLines, datasetKind });
                  if (!allowed()) fail("deadline-exceeded", "Research worker was stopped.");
                  if (!ownsLease()) fail("aborted", "Discovery lease expired.");
                  const saved = await store.create(value, undefined, offline ? claim.token : undefined, allowed);
                  await checkpoint(saved.record?.exclusion ? "invalid" : "completed", saved.record?.exclusion ?? "preserved");
                  if (saved.record?.exclusion) exclusions.push({ key, reason: saved.record.exclusion });
                  if (saved.inserted) forecasts.push(analysisSummary(saved.record));
                } catch (error) {
                  if (["deadline-exceeded", "resource-exhausted", "aborted", "unavailable"].includes(error?.code)) {
                    if (offline && ownsLease()) {
                      let next = now();
                      if (error.code === "resource-exhausted") {
                        const quota = await store.quota();
                        next = quota.dailyRemaining ? Math.max(next + 65_000, quota.holdUntil) :
                          Date.parse(quota.day) + day;
                      }
                      if (error.code === "unavailable") next += 60_000;
                      deferredPlayers++;
                      await checkpoint("deferred", error.code, next);
                      if (error.code === "unavailable" || error.code === "resource-exhausted") continue;
                    }
                    const retry = resume?.position === position ? resume.retry + 1 : 1;
                    if ((offline && (error.code === "resource-exhausted" || retry <= 4)) ||
                        (error.code === "deadline-exceeded" && retry <= 4)) {
                      cursor = { position, retry };
                    }
                    deferred = error.code;
                    more = true;
                    break scan;
                  }
                  const reason = error?.disposition === "held_uncertain" ? "held_uncertain" :
                    startAt - now() <= 600_000 ? "expired" : "invalid";
                  if (ownsLease()) await checkpoint(reason, error?.code ?? "identity_or_evidence", reason === "invalid" ? now() + 5 * 60_000 : null);
                  unresolved.push({ key, reason });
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
      deferred = error.code;
      more = true;
    } finally {
      await store.releaseDiscovery(claim.token, more ? cursor : null);
    }
    return reply(more || exclusions.length ? "partial" : forecasts.length ? "ok" : "empty", { forecasts, more, exclusions, ...(offline && { deferred, deferredPlayers, unresolved, fixturesDiscovered: fixtures.size, playersExamined: scanned,
      plan: { knownRequestIdentities: knownRequests.size, hasUnresolvedDependencies: more } }) });
  }


  async function planOffline() {
    if (mode !== "prospective-test") fail("failed-precondition", "Offline planning requires synthetic evidence.");
    const native = await loadNative();
    const time = now();
    const known = new Map();
    const unresolved = [];
    const scope = { slateDays: 2, fixturesPerSlate: 6, teamsPerFixture: 2, rosterPagesPerTeam: 4, players: 12, requestsPerPlayer: 23 };
    const scopeMaximum = scope.slateDays * (1 + scope.fixturesPerSlate * scope.teamsPerFixture * scope.rosterPagesPerTeam) +
      scope.players * scope.requestsPerPlayer;
    const outsideScope = new Set();
    let players = 0;
    const discover = async profile => {
      const path = requestPath(profile);
      if (!known.has(path)) known.set(path, await store.inspect(profile, ttlFor(profile.type),
        (value, identity, observedAt) => native.readProviderEvidence(value, identity, observedAt, datasetKind).payload));
      return known.get(path);
    };
    const pending = reason => unresolved.push(reason);
    for (const date of slates(time)) {
      const slate = await discover({ type: "fixtures", date });
      if (slate.state !== "fresh") { pending("slate"); continue; }
      try {
        if (listPage(slate.payload, 100, 0) || slate.payload.data.length >= 100) throw new Error();
      } catch {
        slate.state = "invalid";
        pending("slate");
        continue;
      }
      const games = slate.payload.data.filter(game => eligible(game, time))
        .sort((a, b) => Date.parse(a.kickoff_utc) - Date.parse(b.kickoff_utc) || a.match_id.localeCompare(b.match_id));
      if (games.length > scope.fixturesPerSlate) outsideScope.add("fixture_bound");
      for (const game of games.slice(0, scope.fixturesPerSlate)) {
        for (const teamId of [game.home?.id, game.away?.id].sort()) {
          for (let offset = 0; offset < 200; offset += 50) {
            const roster = await discover({ type: "roster", teamId, offset });
            if (roster.state !== "fresh") { pending("roster"); break; }
            let more;
            try { more = listPage(roster.payload, 50, offset); }
            catch { roster.state = "invalid"; pending("roster"); break; }
            for (const player of [...roster.payload.data].sort((a, b) => String(a?.id).localeCompare(String(b?.id)))) {
              if (player?.team_id !== teamId || player?.sport !== "basketball" || player?.league_name !== "NBA" || !player.name) continue;
              if (players >= scope.players) { outsideScope.add("player_bound"); break; }
              players++;
              if (await store.peekForecast(game.match_id + ":" + player.id)) continue;
              const member = await discover({ type: "profile", playerId: player.id });
              if (member.state === "fresh" && (member.payload.data?.id !== player.id ||
                  member.payload.data?.current_team_id !== teamId || member.payload.data?.sport !== "basketball")) {
                member.state = "invalid";
                continue;
              }
              const history = await discover({ type: "history", playerId: player.id, season: game.season });
              if (history.state !== "fresh") { pending("player_history"); continue; }
              const rows = history.payload.data;
              if (rows.length !== 20 || rows.some(row => row?.postseason !== false || row.date >= game.game_date)) continue;
              const team = await discover({ type: "teamHistory", teamId, season: game.season });
              if (team.state !== "fresh") { pending("team_history"); continue; }
              let boxes;
              try {
                if (listPage(team.payload, 200, 0) || team.payload.meta?.source_precedence?.key !== "canonical_game_id") throw new Error();
                boxes = planHistoricalBoxes(rows, team.payload.data, teamId);
              } catch { team.state = "invalid"; continue; }
              for (const profile of boxes) await discover(profile);
            }
            if (!more) break;
            if (offset === 150) outsideScope.add("roster_bound");
          }
        }
      }
    }
    const dependencies = [...known].map(([identity, { state }]) => ({ identity, state }));
    const required = dependencies.filter(row => ["missing", "stale", "temporarily_unavailable"].includes(row.state)).length;
    const quota = await store.quota();
    return { dependencies, unresolved, knownNewReservations: required,
      validCacheHits: dependencies.filter(row => row.state === "fresh").length,
      scope, scopeMaximum, outsideScope: [...outsideScope],
      upperEstimate: required + (unresolved.length ? scopeMaximum - known.size : 0),
      quota, immediatelyAvailable: quota.holdUntil > time ? 0 : Math.min(quota.dailyRemaining, quota.rollingRemaining) };
  }

  const analyze = action(analyzeBatch);
  async function runOfflineBatch({ enabled: workerEnabled, emergencyStop } = {}) {
    const allowed = () => (mode === "prospective-test" || (trusted && mode === "prospective")) && enabled() && Boolean(transport) &&
      workerEnabled?.() === true && emergencyStop?.() === false;
    if (!allowed()) return reply("disabled", { forecasts: [], more: false });
    return execute((native, get, canStart) => analyzeBatch(native, get, canStart, true, allowed), allowed, true);
  }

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
  async function runOfflineWorker(gates, maxBatches = 8) {
    if (!Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > 32) {
      throw new RangeError("Invalid research batch limit.");
    }
    const batches = [];
    for (let i = 0; i < maxBatches; i++) {
      const result = await runOfflineBatch(gates);
      batches.push(result);
      if (!result.more || (result.deferred && result.deferred !== "deadline-exceeded") ||
          gates?.emergencyStop?.() !== false) break;
    }
    return batches;
  }

  return { analyze, review, planOffline, runOfflineBatch, runOfflineWorker, offlineAccounting: date => store.dailyAccounting(date) };
}

module.exports = { createBigBallsActions };
