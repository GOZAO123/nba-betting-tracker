import test from 'node:test';
import assert from 'node:assert/strict';

test('minutes warning: line far above the forecast on an under, far below on an over (owner, 22 Dec)', async () => {
  const { minutesWarning, minutesWarningTable } = await import('../odds/track-results.mjs');
  assert.equal(minutesWarning({ side: 'under', line: 8.5, forecast: 4.6 }), true);   // Alvarado, 21 Dec
  assert.equal(minutesWarning({ side: 'under', line: 8.5, forecast: 6 }), false);
  assert.equal(minutesWarning({ side: 'over', line: 5.5, forecast: 9 }), true);
  assert.equal(minutesWarning({ side: 'over', line: 8.5, forecast: 4.6 }), false);
  assert.equal(minutesWarning({ side: 'under', line: 8.5, forecast: null }), false);
  const l = (day, line, forecast, result) => ({ closingOnly: true, side: 'under', day, line, forecast, result, profit: result === 'win' ? 0.7 : -1, minutes: 29, usualMinutes: 9 });
  const t = minutesWarningTable([l('2026-12-21', 8.5, 4.6, 'loss'), l('2026-12-22', 8.5, 4.6, 'win'), l('2026-12-22', 8.5, 8, 'loss'), { ...l('2026-12-22', 8.5, 4, 'win'), closingOnly: false }]);
  assert.deepEqual(t.fair.map((r) => [r.name, r.lines, r.wins, r.minutesSwing5]), [['Warning', 1, 1, 1], ['No warning', 1, 0, 1]]);
  assert.equal(t.all[0].lines, 2);
});

test('a board keeps only its own slate\'s games (22 Dec: Portland on the 23 Dec slate froze into 22 Dec)', async () => {
  const { slateLines } = await import('../odds/track-results.mjs');
  const lines = [{ startTime: '2026-12-23T00:00:00Z' }, { startTime: '2026-12-23T03:30:00Z' }, { startTime: '2026-12-24T00:30:00Z' }, { startTime: null }];
  assert.deepEqual(slateLines(lines, '2026-12-22').map((l) => l.startTime), ['2026-12-23T00:00:00Z', '2026-12-23T03:30:00Z']);
  assert.deepEqual(slateLines(lines, '2026-12-23').map((l) => l.startTime), ['2026-12-24T00:30:00Z']);
});
