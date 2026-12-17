// SYNTHETIC only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dayDocument } from '../cloud/daily-run.mjs';

const line = (o) => ({ key: o.key, fixtureId: o.g, teamId: o.team, playerName: o.p, market: 'PTS', line: 10.5, over: o.over ?? 1.9,
  under: o.under ?? 1.9, forecast: 9, pOver: 0.45, modelPOver: 0.4, side: o.side ?? 'under', value: 0.05, highlight: true,
  startTime: '2026-12-11T00:00:00Z', result: 'pending', actual: null });
const board = { modelVersion: 'best-v2', modelWeight: 0.5, minValue: 0.03, openLines: 3 };
const teamAbbr = new Map([[1, 'CHI'], [2, 'CLE'], [3, 'BOS']]);

test('rows carry game, team, opponent and, on a later board, the morning price for the same side', () => {
  const lines = [line({ key: 'a', g: 'F1', team: 1, p: 'Alpha', under: 1.85 }), line({ key: 'b', g: 'F1', team: 2, p: 'Beta', side: 'over', over: 2.05 }),
    line({ key: 'c', g: 'F2', team: 3, p: 'Gamma' })];
  const morning = { takenAt: '2026-12-10T11:00:00Z', highlighted: [], prices: { a: { over: 1.8, under: 1.98 }, b: { over: 1.95, under: 1.85 } } };
  const doc = dayDocument({ day: '2026-12-10', board, takenAt: '2026-12-10T23:30:00Z', lines, morning }, { teamAbbr });
  const [a, b, c] = doc.rows;
  assert.deepEqual([a.g, a.tm, a.op, a.mo], ['F1', 'CHI', 'CLE', 1.98]);
  assert.deepEqual([b.tm, b.op, b.mo], ['CLE', 'CHI', 1.95]);
  assert.deepEqual([c.tm, c.op, c.mo], ['BOS', null, null]);         // one-sided game, line not on the morning board
});

test('the morning board itself has no morning price, and missing teams stay null', () => {
  const lines = [line({ key: 'a', g: 'F1', team: 9, p: 'Alpha' })];
  const morning = { takenAt: '2026-12-10T11:00:00Z', highlighted: [], prices: { a: { over: 1.8, under: 1.98 } } };
  const doc = dayDocument({ day: '2026-12-10', board, takenAt: '2026-12-10T11:00:00Z', lines, morning });
  assert.deepEqual([doc.rows[0].tm, doc.rows[0].op, doc.rows[0].mo], [null, null, null]);
});

test('NBA-46: the day document names the board\'s bookmaker, by the board or by date', () => {
  const lines = [line({ key: 'a', g: 'F1', team: 1, p: 'Alpha' })];
  const at = '2026-12-17T21:45:00Z';
  assert.equal(dayDocument({ day: '2026-12-17', board: { ...board, bookmaker: 'bwin.pt' }, takenAt: at, lines }).bookmaker, 'bwin.pt');
  assert.equal(dayDocument({ day: '2026-12-16', board: { ...board, bookmaker: 'betano.pt' }, takenAt: at, lines }).bookmaker, 'betano.pt');
  assert.equal(dayDocument({ day: '2026-12-10', board, takenAt: at, lines }).bookmaker, 'betano.pt');
  assert.equal(dayDocument({ day: '2026-12-14', board, takenAt: at, lines }).bookmaker, 'bwin.pt');
  assert.equal(dayDocument({ day: '2026-12-20', board, takenAt: at, lines }).bookmaker, null);
});
