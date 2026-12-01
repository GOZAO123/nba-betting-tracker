"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, after } = require("node:test");
const { createMockForecastStore, createMockProvider, createMockResearchAnalysis, isMockResearchEnvironment } = require("./mock-research-analysis");
const { stageResearchModels } = require("./stage-research-models");

const staged = mkdtempSync(join(tmpdir(), "mock-research-models-"));
stageResearchModels(staged);
after(() => rmSync(staged, { recursive: true, force: true }));
const loadRanker = async () => (await import(pathToFileURL(join(staged, "research-candidate-ranking.mjs")))).rankResearchCandidates;
const auth = { uid: "synthetic-owner", token: { email_verified: true } };
const request = { auth, data: { playerId: "demo-orbit" } };
const hour = 3600_000;
class CallableError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function harness(options = {}) {
  let time = Date.parse("2026-12-01T22:00:00Z");
  const calls = { fixture: [], history: [] };
  const mock = createMockProvider();
  const store = options.store ?? createMockForecastStore();
  const provider = {
    fixtures(params) { calls.fixture.push(params); const rows = mock.fixtures(params); return options.fixture ? options.fixture(rows) : rows; },
    history(params) { calls.history.push(params); const rows = mock.history(params); return options.history ? options.history(rows) : rows; }
  };
  const run = createMockResearchAnalysis({ HttpsError: CallableError, ownerUid: auth.uid, enabled: () => options.enabled ?? true,
    loadRanker: options.loadRanker ?? loadRanker, provider, store, now: () => time++, tick: async () => { time++; } });
  return { run, calls, store, setTime: value => { time = value; } };
}

test("demo-only environment and callable reject access and extra controls before acquisition or storage", async () => {
  assert.equal(isMockResearchEnvironment({}), false);
  const local = { FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: "demo-nba-statistical-research" };
  assert.equal(isMockResearchEnvironment(local), true);
  assert.equal(isMockResearchEnvironment({ ...local, FUNCTIONS_EMULATOR: "false" }), false);
  assert.equal(isMockResearchEnvironment({ ...local, GCLOUD_PROJECT: "other-project" }), false);
  assert.equal(isMockResearchEnvironment({ ...local, GOOGLE_CLOUD_PROJECT: "other-project" }), false);
  const store = { get() { assert.fail("Storage reached before validation"); } };
  const off = harness({ enabled: false, store });
  for (const [body, code] of [
    [{ data: request.data }, "unauthenticated"],
    [{ ...request, auth: { ...auth, uid: "different" } }, "permission-denied"],
    [{ ...request, auth: { ...auth, token: { email_verified: false } } }, "permission-denied"],
    [request, "failed-precondition"]
  ]) await assert.rejects(off.run(body), { code });
  const on = harness({ store });
  for (const extra of [{ url: "https://invalid.example/" }, { cutoff: 0 }, { apiKey: "synthetic" }, { result: {} }]) {
    await assert.rejects(on.run({ ...request, data: { ...request.data, ...extra } }), { code: "invalid-argument" });
  }
  assert.deepEqual(off.calls, { fixture: [], history: [] });
  assert.deepEqual(on.calls, off.calls);
});

test("concurrent and repeated calls preserve one write-once forecast with all eight existing models and no network", async () => {
  const oldFetch = global.fetch;
  global.fetch = () => assert.fail("Mock analysis attempted network");
  try {
    const h = harness();
    const [first, second] = await Promise.all([h.run(request), h.run(request)]);
    assert.deepEqual(first, second);
    assert.equal(first.status, "ok");
    assert.equal(first.timing, "schedule_only");
    assert.equal(first.participation, "conditional_on_playing");
    assert.equal(first.datasetKind, "synthetic");
    assert.ok(first.cutoff > first.freshness.fixtureObservedAt && first.preservedAt >= first.cutoff);
    assert.deepEqual(first.rows.map(row => row.market).sort(), ["3PT", "AST", "PA", "PR", "PRA", "PTS", "RA", "REB"]);
    for (const row of first.rows) {
      assert.equal(row.history.validSampleSize, 20);
      assert.ok(Number.isFinite(row.history.sampleStandardDeviation));
      assert.ok(Number.isFinite(row.pointProjection.projection));
      assert.ok(Number.isFinite(row.disagreement.over));
      assert.deepEqual(Object.keys(row.probabilities), ["P0", "P1", "P2"]);
    }
    assert.deepEqual(h.calls.fixture, [{ utcDate: "2026-12-02", limit: 8 }]);
    assert.equal(h.calls.history[0].limit, 20);
    assert.equal(h.calls.history.length, 1);
    const stored = h.store.get(first.id);
    assert.equal(stored.input.historyByAthlete["demo-orbit"].length, 20);
    assert.equal(h.store.create(first.id, {}), false);
    first.rows[0].pointProjection.projection = -1;
    assert.deepEqual(await h.run(request), second);
    assert.deepEqual(h.store.get(first.id), stored);
  } finally { global.fetch = oldFetch; }
});

test("refreshes history incrementally, reuses fresh fixtures and refuses exhausted local capacity", async () => {
  const h = harness();
  const first = await h.run(request);
  const original = h.store.get(first.id);
  h.setTime(Date.parse("2026-12-02T03:00:00Z"));
  const refreshed = await h.run(request);
  assert.equal(refreshed.status, "ok");
  assert.ok(Number.isInteger(h.calls.history[1].after));
  assert.equal(h.calls.history[1].after, Math.floor(Date.parse("2026-12-01T22:00:00Z") / (24 * hour)) - 1);
  assert.notEqual(refreshed.id, first.id);
  assert.deepEqual(h.store.get(first.id), original);
  const insufficient = harness({ history: () => [] });
  assert.equal((await insufficient.run(request)).status, "insufficient");
  assert.equal((await insufficient.run(request)).status, "insufficient");
  assert.equal(insufficient.calls.fixture.length, 1);
  assert.equal(insufficient.calls.history.length, 1);
  const staleHistory = harness({ history: rows => rows.slice(0, -1) });
  assert.equal((await staleHistory.run(request)).status, "insufficient");
  const full = harness({ store: createMockForecastStore(0) });
  await assert.rejects(full.run(request), { code: "resource-exhausted" });
  assert.deepEqual(full.calls, { fixture: [], history: [] });
});

test("rejects conflicting, oversized and future provider evidence, and blocks late preservation", async () => {
  for (const options of [
    { fixture: rows => [...rows, ...rows, ...rows] },
    { fixture: rows => [{ ...rows[0], awayTeamId: "different" }] },
    { fixture: rows => [{ ...rows[0], datasetKind: "genuine" }] },
    { history: rows => [...rows, rows[0]] },
    { history: rows => [{ ...rows[0], row: { ...rows[0].row, result: null } }] },
    { history: rows => { rows[0].row.observation.observedAt = Date.parse("2026-12-03T00:00:00Z"); return rows; } }
  ]) await assert.rejects(harness(options).run(request), { code: "data-loss" });
  const empty = harness({ fixture: () => [] });
  assert.equal((await empty.run(request)).status, "empty");
  assert.equal(empty.calls.history.length, 0);
  const late = harness();
  late.setTime(Date.parse("2026-12-01T23:50:00Z"));
  assert.equal((await late.run(request)).status, "empty");
  assert.deepEqual(late.calls, { fixture: [], history: [] });
  const closes = harness({ loadRanker: async () => {
    const rank = await loadRanker();
    return input => { closes.setTime(Date.parse("2026-12-01T23:50:00Z")); return rank(input); };
  } });
  await assert.rejects(closes.run(request), { code: "failed-precondition" });
  const stale = harness({ loadRanker: async () => {
    stale.setTime(Date.parse("2026-12-02T06:00:00Z"));
    return loadRanker();
  } });
  await assert.rejects(stale.run(request), { code: "failed-precondition" });
});

test("existing client ledger restrictions remain and mock forecasts have no Firestore path", () => {
  const rules = readFileSync(join(__dirname, "..", "firestore.rules"), "utf8");
  assert.match(rules, /match \/users\/\{userId\}\/data\/checklist \{\s*allow read, write: if isOwner\(userId\)/);
  assert.match(rules, /propResearchLedger\/\{recordId\} \{\s*allow read: if isOwner\(userId\);\s*allow create, update, delete: if false/);
  assert.doesNotMatch(rules.replace(/^\s*\/\/.*$/gm, ""), /\{document=\*\*\}|match[^\n]*mock/i);
});
