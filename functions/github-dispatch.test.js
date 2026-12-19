"use strict";
// SYNTHETIC only: no real GitHub request or token is used.
const test = require("node:test");
const assert = require("node:assert/strict");
const { DISPATCH_URL, startDailyRun } = require("./github-dispatch");

test("starts daily.yml on main with the token, and reports 204 as success", async () => {
  const calls = [];
  const result = await startDailyRun({ token: "SYNTHETIC-TOKEN", fetchImpl: async (url, options) => { calls.push([url, options]); return { status: 204 }; } });
  assert.deepEqual(result, { ok: true, status: 204 });
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, DISPATCH_URL);
  assert.equal(url, "https://api.github.com/repos/GOZAO123/nba-betting-data/actions/workflows/daily.yml/dispatches");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.Authorization, "Bearer SYNTHETIC-TOKEN");
  assert.deepEqual(JSON.parse(options.body), { ref: "main" });
});

test("never throws, never returns the token, and sends nothing without a token", async () => {
  let sent = 0;
  assert.deepEqual(await startDailyRun({ token: "", fetchImpl: async () => { sent++; } }), { ok: false, reason: "missing token" });
  assert.equal(sent, 0);
  assert.deepEqual(await startDailyRun({ token: "SYNTHETIC-TOKEN", fetchImpl: async () => ({ status: 403 }) }), { ok: false, status: 403 });
  const failed = await startDailyRun({ token: "SYNTHETIC-TOKEN", fetchImpl: async () => { throw new Error("boom SYNTHETIC-TOKEN"); } });
  assert.deepEqual(failed, { ok: false, reason: "network" });
  assert.ok(!JSON.stringify(failed).includes("SYNTHETIC-TOKEN"));
});

test("hockey run uses the same token and its own workflow", async () => {
  const { HOCKEY_DISPATCH_URL, startHockeyRun } = require("./github-dispatch");
  const calls = [];
  const r = await startHockeyRun({ token: "SYNTHETIC-TOKEN", fetchImpl: async (url) => { calls.push(url); return { status: 204 }; } });
  assert.equal(r.ok, true);
  assert.equal(calls[0], HOCKEY_DISPATCH_URL);
  assert.match(HOCKEY_DISPATCH_URL, /nba-betting-data\/actions\/workflows\/hockey\.yml\/dispatches$/);
});
