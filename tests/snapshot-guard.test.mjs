import test from 'node:test';
import assert from 'node:assert/strict';
import { firstTipoffFromScoreboard, guardPlan, guardSnapshots } from '../cloud/snapshot-guard.mjs';
import { firestore } from '../cloud/firestore-rest.mjs';

const at = iso => Date.parse(iso);
// 12 Dec 2026 slate: games from 21:00 UTC (22:00 Lisbon) to 03:00 UTC on 13 Dec.
const board = { events: [
  { date: '2026-12-13T01:00Z' }, { date: '2026-12-12T21:00Z' }, { date: '2026-12-13T03:00Z' },
  { date: '2026-12-13T12:00Z' },                       // next slate day: ignored
  { date: 'not a date' }, {}
] };
const emptyMorning = { morningAt: '2026-12-12T11:00:01Z', morningLines: 0, attempts: { morning: 1 }, firstTipoff: null };

test('the first tip-off comes from the slate day\'s games only', () => {
  assert.equal(firstTipoffFromScoreboard(board, '2026-12-12'), '2026-12-12T21:00:00.000Z');
  assert.equal(firstTipoffFromScoreboard({ events: [] }, '2026-12-12'), null);
  assert.equal(firstTipoffFromScoreboard(null, '2026-12-12'), null);
});

test('an empty morning gets the ESPN tip-off at once, and no retry before 16:00 Lisbon', () => {
  const plan = guardPlan(emptyMorning, { nowMs: at('2026-12-12T11:01:00Z'), espnTipoff: '2026-12-12T21:00:00.000Z' });
  assert.deepEqual(plan.update, { firstTipoff: '2026-12-12T21:00:00.000Z' });
});

test('an empty morning is retried once from 16:00 Lisbon, at least an hour before tip-off', () => {
  const record = { ...emptyMorning, firstTipoff: '2026-12-12T21:00:00.000Z' };
  const plan = guardPlan(record, { nowMs: at('2026-12-12T17:50:00Z'), espnTipoff: null });
  assert.ok('morningAt' in plan.update && plan.update.morningAt === undefined);
  assert.equal(plan.update.morningRetryAt, '2026-12-12T17:50:00.000Z');
  // Already retried, no attempt left, closing taken, too close to tip-off: nothing.
  assert.equal(guardPlan({ ...record, morningRetryAt: 'x' }, { nowMs: at('2026-12-12T17:50:00Z') }), null);
  assert.equal(guardPlan({ ...record, attempts: { morning: 2 } }, { nowMs: at('2026-12-12T17:50:00Z') }), null);
  assert.equal(guardPlan({ ...record, closingAt: 'x' }, { nowMs: at('2026-12-12T17:50:00Z') }), null);
  assert.equal(guardPlan(record, { nowMs: at('2026-12-12T20:10:00Z') }), null);
});

test('a morning with lines, a day not started, or a day without games is left alone', () => {
  const now = at('2026-12-12T17:50:00Z');
  assert.equal(guardPlan({ morningAt: 'x', morningLines: 800, attempts: { morning: 1 }, firstTipoff: '2026-12-12T21:00:00Z' }, { nowMs: now }), null);
  assert.equal(guardPlan({ attempts: { morning: 1 } }, { nowMs: now, espnTipoff: '2026-12-12T21:00:00Z' }), null);
  assert.equal(guardPlan(emptyMorning, { nowMs: now, espnTipoff: null }), null);
  assert.equal(guardPlan(emptyMorning, { nowMs: now, espnTipoff: '2026-12-12T17:00:00Z' }), null);   // tip-off already past
});

test('the guard writes only the named fields, conditional on the record not having changed', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : null });
    if (String(url).includes('espn.com')) return new Response(JSON.stringify(board));
    if ((options.method ?? 'GET') === 'GET') {
      return new Response(JSON.stringify({ updateTime: '2026-12-12T11:01:00.123456Z', fields: {
        morningAt: { stringValue: '2026-12-12T11:00:01Z' }, morningLines: { integerValue: '0' },
        attempts: { mapValue: { fields: { morning: { integerValue: '1' } } } }, firstTipoff: { nullValue: null } } }));
    }
    return new Response('{}');
  };
  const db = firestore('t', { fetchImpl });
  const logs = [];
  const plan = await guardSnapshots({ db, nowMs: at('2026-12-12T11:02:00Z'), fetchImpl, log: m => logs.push(m) });
  assert.deepEqual(plan.update, { firstTipoff: '2026-12-12T21:00:00.000Z' });
  const write = calls.find(c => c.method === 'PATCH');
  assert.match(write.url, /betanoSnapshotDays\/2026-12-12\?updateMask\.fieldPaths=firstTipoff&currentDocument\.updateTime=2026-12-12T11%3A01%3A00\.123456Z$/);
  assert.deepEqual(write.body, { fields: { firstTipoff: { stringValue: '2026-12-12T21:00:00.000Z' } } });
  assert.match(logs[0], /first tip-off/);
  assert.ok(calls.every(c => !c.url.includes('oddspapi')));
});

test('deleting a field sends it in the mask but not in the body', async () => {
  let sent;
  const db = firestore('t', { fetchImpl: async (url, options) => { sent = { url: String(url), body: JSON.parse(options.body) }; return new Response('{}'); } });
  await db.update('betanoSnapshotDays/d', { morningAt: undefined, morningRetryAt: 'x' });
  assert.match(sent.url, /updateMask\.fieldPaths=morningAt&updateMask\.fieldPaths=morningRetryAt$/);
  assert.deepEqual(sent.body, { fields: { morningRetryAt: { stringValue: 'x' } } });
});
