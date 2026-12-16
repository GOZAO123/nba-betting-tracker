// SYNTHETIC only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { resultsDocuments } from '../cloud/daily-run.mjs';

const line = o => ({ day: '2026-12-08', fixtureId: 'F1', teamId: 1, playerName: 'Alpha', market: 'PTS', line: 10.5, side: 'under',
  pOver: 0.4, value: 0.05, forecast: 9.1, price: 1.9, highlight: true, result: 'win', actual: 8, profit: 0.9, clv: -0.1,
  startTime: '2026-12-09T00:00:00Z', ...o });

test('finished highlights go into monthly documents with teams; pending and plain lines stay out', () => {
  const settled = [line({}), line({ teamId: 2, playerName: 'Beta', side: 'over', pOver: 0.62, result: 'loss', profit: -1 }),
    line({ playerName: 'Gamma', result: 'pending', profit: null }), line({ playerName: 'Delta', highlight: false }),
    line({ playerName: 'Alpha', closingOnly: true, board: 'closing', clv: null }),
    line({ day: '2027-01-02', playerName: 'Eps', result: 'void', profit: 0, actual: null })];
  const { index, months } = resultsDocuments(settled, { teamAbbr: new Map([[1, 'CHI'], [2, 'ORL']]), nowMs: Date.parse('2027-01-03T10:00:00Z') });
  assert.deepEqual(index.months, ['2026-12', '2027-01']);
  const dec = months['2026-12'].rows;
  assert.deepEqual(dec.map(r => [r.p, r.b, r.res]), [['Alpha', 'm', 'win'], ['Alpha', 'c', 'win'], ['Beta', 'm', 'loss']]);
  assert.deepEqual([dec[0].tm, dec[0].op, dec[0].pp, dec[2].pp], ['CHI', 'ORL', 0.6, 0.62]);
  assert.equal(months['2027-01'].rows[0].res, 'void');
});

test('calibration counts use every decided morning line, by the board chance for its side', () => {
  const settled = [line({}), line({ highlight: false, result: 'loss', pOver: 0.45 }), line({ highlight: false, side: 'over', pOver: 0.72, result: 'win' }),
    line({ closingOnly: true }), line({ result: 'void' }), line({ result: 'pending' })];
  const { index } = resultsDocuments(settled);
  const calib = index.days[0].calib;
  assert.deepEqual(calib[5], [1, 0.55, 0]);   // 55% chance, lost
  assert.deepEqual(calib[6], [1, 0.6, 1]);    // 60% chance, won
  assert.deepEqual(calib[7], [1, 0.72, 1]);
  assert.equal(calib.reduce((n, b) => n + b[0], 0), 3);   // closing-only, void and pending lines are not counted
});

test('NBA-43: rows carry minutes played and the usual minutes, rounded; unknown stays null', () => {
  const { months } = resultsDocuments([line({ minutes: 36.6, usualMinutes: 25.8 }), line({ playerName: 'Beta', minutes: null, usualMinutes: null })]);
  const rows = months['2026-12'].rows;
  assert.deepEqual(rows.map(r => [r.p, r.mn, r.um]), [['Alpha', 37, 26], ['Beta', null, null]]);
});
