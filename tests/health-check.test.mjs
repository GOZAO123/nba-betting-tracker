import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { boardToCheck, alertText, healthCheck } from '../cloud/health-check.mjs';

const at = iso => Date.parse(iso);
const board = (taken, lines, created = taken, day = '2026-12-12') =>
  ({ slateDay: day, snapshotTakenAt: taken, createdAt: created, lines: Array.from({ length: lines }, () => ({})) });

test('only the first empty board of a day, frozen in this run, is checked', () => {
  const now = at('2026-12-12T19:33:00Z');
  const first = board('2026-12-12T19:30:00Z', 0, '2026-12-12T19:31:30Z');
  assert.equal(boardToCheck([first], now), first);
  assert.equal(boardToCheck([first], at('2026-12-12T20:00:00Z')), null);                          // not from this run
  assert.equal(boardToCheck([board('2026-12-12T19:30:00Z', 400, '2026-12-12T19:31:30Z')], now), null); // has lines
  const second = board('2026-12-12T20:30:00Z', 0, '2026-12-12T20:31:30Z');
  assert.equal(boardToCheck([first, second], at('2026-12-12T20:33:00Z')), null);                  // already alerted today
  const nextDay = board('2026-12-13T19:30:00Z', 0, '2026-12-13T19:31:30Z', '2026-12-13');
  assert.equal(boardToCheck([first, second, nextDay], at('2026-12-13T19:33:00Z')), nextDay);       // a new day alerts again
  assert.equal(boardToCheck([], now), null);
});

test('the alert names the day, the games and the snapshot time in Lisbon', () => {
  assert.equal(alertText(board('2026-12-12T20:45:00Z', 0), 9),
    '2026-12-12: ESPN lists 9 NBA games, but the bwin.pt snapshot at 20:45 Lisbon has 0 player lines. ' +
    'OddsPapi is not delivering bwin.pt odds for these games, so there is no board today.');
});

test('the run fails only when ESPN lists games for that day, and never calls OddsPapi', async () => {
  const root = mkdtempSync(join(tmpdir(), 'health-'));
  try {
    mkdirSync(join(root, 'tracking', 'boards'), { recursive: true });
    writeFileSync(join(root, 'tracking', 'boards', 'board-2026-12-12T20-45-00Z.json'),
      JSON.stringify(board('2026-12-12T20:45:00Z', 0, '2026-12-12T20:46:30Z')));
    const urls = [];
    const espn = events => async url => { urls.push(String(url)); return new Response(JSON.stringify({ events })); };
    const logs = [];
    const games = [{ date: '2026-12-12T22:00Z' }, { date: '2026-12-13T00:00Z' }];
    const bad = await healthCheck({ dataDir: root, nowMs: at('2026-12-12T20:48:00Z'), fetchImpl: espn(games), log: m => logs.push(m) });
    assert.equal(bad.ok, false);
    assert.match(bad.message, /ESPN lists 2 NBA games/);
    assert.match(logs.at(-1), /^::error title=No bookmaker lines::/);
    const none = await healthCheck({ dataDir: root, nowMs: at('2026-12-12T20:48:00Z'), fetchImpl: espn([]), log: () => {} });
    assert.equal(none.ok, true);
    const down = await healthCheck({ dataDir: root, nowMs: at('2026-12-12T20:48:00Z'), fetchImpl: async () => new Response('x', { status: 503 }), log: () => {} });
    assert.equal(down.ok, true);
    assert.ok(urls.every(u => u.includes('espn.com') && u.includes('dates=20261212')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});
