"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { createBigBallsTransport, requestPath } = require("./bigballs-transport");
const id = "12000000-0000-0000-0000-000000000001";
const profile = { type: "roster", teamId: id, offset: 50 };
const headers = { "content-type": "application/json", "bbs-version": "2026-11-09" };
const success = body => new Response(JSON.stringify(body), { status: 200, headers });

test("networking defaults disabled and only fixed documented request profiles compile", async () => {
  await assert.rejects(createBigBallsTransport()(profile, randomUUID()), { code: "failed-precondition" });
  assert.throws(() => requestPath({ type: "profile", playerId: "https://example.test/" }));
  assert.throws(() => requestPath({ ...profile, offset: 51 }));
  assert.throws(() => requestPath({ type: "fixtures", date: "2026-02-31" }));
  assert.throws(() => requestPath({ type: "url", url: "https://example.test" }));
  assert.equal(requestPath(profile), "/v1/players?sport=basketball&league=nba&teamId=" + id + "&limit=50&offset=50");
  assert.equal(requestPath({ type: "history", playerId: id, season: 2026 }),
    "/v1/players/" + id + "/gamelog?season=2026&limit=20&postseason=false");
  assert.match(requestPath({ type: "fixtures", date: "2026-12-01" }), /limit=100&offset=0$/);
  assert.match(requestPath({ type: "teamHistory", teamId: id, season: 2026 }), /status=finished&limit=200&offset=0$/);
  assert.match(requestPath({ type: "box", matchId: id }), /\/box$/);
});

test("injected requests enforce origin, authentication, version and bounded body", async () => {
  const token = randomUUID();
  const request = createBigBallsTransport({ offlineCredential: "offline-placeholder", offlineFetch(url, options) {
    assert.equal(url, "https://api.bigballsdata.com" + requestPath(profile));
    assert.equal(options.headers["x-api-key"], "offline-placeholder");
    assert.equal(options.headers["Bbs-Version"], "2026-11-09");
    assert.equal(options.redirect, "manual");
    assert.ok(options.signal instanceof AbortSignal);
    return success({ data: [] });
  } });
  const result = await request(profile, token);
  assert.equal(result.meta.acquisitionRef, token);
  assert.match(result.meta.sha256, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(result), /offline-placeholder/);
});

test("redirects, malformed envelopes, version drift and oversize responses fail without retries", async () => {
  for (const fake of [
    () => new Response(null, { status: 302, headers: { location: "https://example.test" } }),
    () => new Response("{", { headers }),
    () => success({ data: {}, error: { message: "private-message" } }),
    () => new Response(JSON.stringify({ data: [] }), { headers: { ...headers, "bbs-version": "other" } }),
    () => success({ data: ["x".repeat(400_000)] }),
    () => { throw new Error("offline-placeholder private-message"); }
  ]) {
    let calls = 0;
    const request = createBigBallsTransport({ offlineCredential: "offline-placeholder", offlineFetch() { calls++; return fake(); } });
    await assert.rejects(request(profile, randomUUID()), error =>
      error.code === "unavailable" && !/private-message|offline-placeholder/.test(String(error)) && !error.cause);
    assert.equal(calls, 1);
  }
});

test("429 produces a sanitized cooldown without automatic retries", async () => {
  let calls = 0;
  const request = createBigBallsTransport({ offlineCredential: "offline-placeholder", offlineFetch() {
    calls++;
    return new Response("private-message", { status: 429, headers: { "retry-after": "120" } });
  } });
  await assert.rejects(request(profile, randomUUID()), error =>
    error.code === "resource-exhausted" && error.holdMs === 120_000 && !String(error).includes("private-message"));
  assert.equal(calls, 1);
});
