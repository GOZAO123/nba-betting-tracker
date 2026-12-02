"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { test, after } = require("node:test");
const { createMockProvider, createMockResearchAnalysis, isMockResearchEnvironment } = require("./mock-research-analysis");
const { stageResearchModels } = require("./stage-research-models");

function createMockForecastStore() {
  const records = new Map();
  const cache = new Map();
  const pending = new Map();
  return {
    async acquire(key, fresh, load) {
      const previous = cache.get(key);
      if (previous && fresh(previous)) return previous;
      const value = await load(previous);
      cache.set(key, value);
      return value;
    },
    async run(key, operation) {
      if (!pending.has(key)) pending.set(key, operation().finally(() => pending.delete(key)));
      return structuredClone(await pending.get(key));
    },
    get: key => structuredClone(records.get(key)),
    create(key, record) {
      if (records.has(key)) return false;
      records.set(key, structuredClone(record));
      return true;
    }
  };
}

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
    loadRanker: options.loadRanker ?? loadRanker, provider, store, now: options.now ?? (() => time++), tick: async () => { time++; } });
  return { run, calls, store, setTime: value => { time = value; } };
}

test("demo-only environment and callable reject access and extra controls before acquisition or storage", async () => {
  assert.equal(isMockResearchEnvironment({}), false);
  const local = { FUNCTIONS_EMULATOR: "true", GCLOUD_PROJECT: "demo-nba-statistical-research",
    FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099" };
  assert.equal(isMockResearchEnvironment(local), true);
  assert.equal(isMockResearchEnvironment({ ...local, FIRESTORE_EMULATOR_HOST: "" }), false);
  assert.equal(isMockResearchEnvironment({ ...local, FIREBASE_AUTH_EMULATOR_HOST: "other.example:9099" }), false);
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

test("refreshes history incrementally and reuses fresh fixtures", async () => {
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

test("existing client ledger restrictions remain and synthetic persistence has no client access rule", () => {
  const rules = readFileSync(join(__dirname, "..", "firestore.rules"), "utf8");
  assert.match(rules, /match \/users\/\{userId\}\/data\/checklist \{\s*allow read, write: if isOwner\(userId\)/);
  assert.match(rules, /propResearchLedger\/\{recordId\} \{\s*allow read: if isOwner\(userId\);\s*allow create, update, delete: if false/);
  assert.doesNotMatch(rules.replace(/^\s*\/\/.*$/gm, ""), /\{document=\*\*\}|match[^\n]*mock/i);
});

test("overlapping admissions can share evidence retrieved later while keeping the earlier history cutoff", async () => {
  let time = Date.parse("2026-12-01T22:00:00Z");
  const earlyAdmission = time;
  const now = () => time++;
  const cache = createMockForecastStore();
  const earlyStore = createMockForecastStore();
  const lateStore = createMockForecastStore();
  let resume;
  let entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  earlyStore.acquire = async (key, fresh, load) => {
    if (key === "fixtures") await new Promise(resolve => { resume = resolve; entered(); });
    return cache.acquire(key, fresh, load);
  };
  lateStore.acquire = cache.acquire;
  const early = harness({ now, store: earlyStore });
  const late = harness({ now, store: lateStore });
  const pending = early.run(request);
  await waiting;
  time += 1_000;
  const later = await late.run(request);
  resume();
  const earlier = await pending;
  assert.equal(earlier.status, "ok");
  assert.equal(later.status, "ok");
  assert.deepEqual(early.calls, { fixture: [], history: [] });
  assert.equal(late.calls.history.length, 1);
  assert.ok(earlier.freshness.historyObservedAt > earlyAdmission);
  assert.ok(earlier.freshness.historyObservedAt < earlier.cutoff);
  assert.ok(earlyStore.get(earlier.id).input.historyByAthlete["demo-orbit"]
    .every(row => row.observation.observedAt < earlyAdmission));
});

test("future cache retrieval and archive observations at the admission cutoff force fresh acquisition", async () => {
  const admission = Date.parse("2026-12-01T22:00:00Z");
  const provider = createMockProvider();
  const entries = provider.history({ cutoff: admission, limit: 20 });
  entries.at(-1).row.observation.observedAt = admission;
  const supplied = {
    fixtures: { utcDate: "2026-12-02", observedAt: admission + 10_000, rows: [] },
    history: { historyDay: Math.floor(admission / (24 * hour)), observedAt: admission, entries }
  };
  const store = createMockForecastStore();
  store.acquire = (key, fresh, load) => {
    assert.equal(fresh(supplied[key]), false);
    return load(supplied[key]);
  };
  const h = harness({ store });
  assert.equal((await h.run(request)).status, "ok");
  assert.equal(h.calls.fixture.length, 1);
  assert.equal(h.calls.history[0].cutoff, admission);
  assert.equal(h.calls.history[0].after, null);
});

test("evidence aging during ranking prevents immutable preservation", async () => {
  const admission = Date.parse("2026-12-01T22:00:00Z");
  const h = harness({ loadRanker: async () => {
    const rank = await loadRanker();
    return input => {
      h.setTime(admission + 60_100);
      return rank(input);
    };
  } });
  await assert.rejects(h.run(request), { code: "failed-precondition" });
  assert.equal(h.store.get("synthetic:demo-fixture-" + Date.parse("2026-12-02T00:00:00Z") + ":demo-orbit"), undefined);
});
