import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  RACE_SINCE, recentreShifts, seasonAverageChance, seasonValuesReader, raceChances, raceHighlights, valueSide,
  auc, calibrationError, scoreContestants, agreementTable, raceSummary, periodOf, formatRaceReport, seasonOf
} from '../odds/shadow-race.mjs';
import { resultSummary } from '../odds/shadow-boards.mjs';

// Synthetic lines only.
const line = (o = {}) => ({ key: 'k', playerId: 1, fixtureId: 'F', gameDate: '2026-12-17', market: 'PTS', line: 20.5, over: 1.9, under: 1.9,
  modelPOver: 0.5, side: 'over', highlight: false, roleChange: false, injuryStatus: null, ...o });
const close = (a, b) => Math.abs(a - b) < 1e-9;

test('the race is fixed to start on the first slate after the merge', () => {
  assert.equal(RACE_SINCE, '2026-12-17');
});

test('bookmaker periods: Betano until 10 Dec, bwin.pt from 13 Dec, then each board\'s own bookmaker', () => {
  assert.equal(periodOf('2026-12-08'), 'betano-1');
  assert.equal(periodOf('2026-12-10'), 'betano-1');
  assert.equal(periodOf('2026-12-13'), 'bwin');
  assert.equal(periodOf('2026-12-24'), 'bwin');
  assert.equal(periodOf('2026-12-11'), 'other');
  // NBA-42: a board's own bookmaker wins over the dates.
  assert.equal(periodOf('2026-12-17', 'betano.pt'), 'betano-2');
  assert.equal(periodOf('2026-12-18', 'bwin.pt'), 'bwin');
  assert.equal(periodOf('2026-12-08', 'betano.pt'), 'betano-1');
});

test('re-centring: shift = (over won − model chance) / (n + 100), capped at ±10 pts, per market', () => {
  const earlier = [
    ...Array.from({ length: 100 }, () => line({ modelPOver: 0.4, actual: 25, result: 'win' })),   // over won, model said 40%
    line({ market: 'REB', modelPOver: 0.5, actual: 3, line: 5.5, result: 'loss' }),
    line({ modelPOver: 0.9, actual: 30, result: 'void' })                                           // not settled: ignored
  ];
  const s = recentreShifts(earlier);
  assert.equal(s.PTS.n, 100);
  assert.equal(s.PTS.shift, 0.10);                    // 60 / 200 = 0.30, capped at +10 pts
  const few = recentreShifts(Array.from({ length: 10 }, () => line({ modelPOver: 0.4, actual: 25, result: 'win' })));
  assert.ok(close(few.PTS.shift, 6 / 110));
  assert.ok(close(s.REB.shift, -0.5 / 101));
  assert.deepEqual(recentreShifts([]), {});
});

test('season average needs 5 games; Poisson for 3PT, rounded normal otherwise', () => {
  assert.equal(seasonAverageChance([20, 22, 24, 26], 'PTS', 20.5), null);
  const p = seasonAverageChance([30, 30, 30, 30, 30], 'PTS', 20.5);   // spread floored at 1
  assert.ok(p > 0.98 && p <= 0.99);
  const three = seasonAverageChance([2, 2, 2, 2, 2], '3PT', 1.5);
  assert.ok(Math.abs(three - (1 - 3 * Math.exp(-2))) < 1e-6);          // P(X >= 2) for Poisson(2)
  assert.equal(seasonOf('2026-12-17'), 2026);
  assert.equal(seasonOf('2027-03-01'), 2026);
});

test('season values only use earlier games of the same season (point-in-time)', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE game(game_id TEXT, season_start_year INTEGER, game_date TEXT);
    CREATE TABLE player_game(game_id TEXT, player_id INTEGER, pts INTEGER)`);
  const add = (id, season, date, pts) => {
    db.prepare('INSERT INTO game VALUES (?,?,?)').run(id, season, date);
    db.prepare('INSERT INTO player_game VALUES (?,?,?)').run(id, 7, pts);
  };
  add('a', 2025, '2026-04-01', 40);       // last season: not used
  add('b', 2026, '2026-12-15', 10);
  add('c', 2026, '2026-12-17', 99);       // same day as the forecast: not used
  const rows = seasonValuesReader({ db })(7, '2026-12-17');
  assert.deepEqual(rows.map(r => r.pts), [10]);
});

test('contestants: R1 is the official 50/50, R3 is 20/80, R2 shifts the model, R5 averages 1–4', () => {
  const l = line({ modelPOver: 0.6 });   // book 0.5 at 1.90/1.90
  const rows = [10, 30, 30, 30, 30].map(pts => ({ pts }));   // mean 26
  const c = raceChances(l, { shifts: { PTS: { shift: 0.04 } }, seasonRows: rows });
  assert.ok(close(c.p.book, 0.5));
  assert.ok(close(c.p.R1, 0.55));
  assert.ok(close(c.p.R2, 0.57));
  assert.ok(close(c.p.R3, 0.52));
  assert.ok(close(c.p.D, 0.535));
  assert.ok(c.p.R4 > 0.5);
  assert.ok(close(c.p.R5, (c.p.R1 + c.p.R2 + c.p.R3 + c.p.R4) / 4));
  assert.equal(c.voters, 4);
  // No season data: R4 has no view, R5 averages the other three.
  const c2 = raceChances(l, {});
  assert.equal(c2.p.R4, null);
  assert.equal(c2.voters, 3);
  assert.ok(close(c2.p.R5, (0.55 + 0.55 + 0.52) / 3));
});

test('owner\'s worked example: 3 of 5 vote over, but the average is below the bar, so no highlight', () => {
  // Over 1.75 needs 57.1% to break even and 58.9% for the usual +3% value bar. The average is 53%.
  const l = line({ over: 1.75, under: 1.9 });
  assert.equal(valueSide(l, 0.60)?.side, 'over');
  assert.equal(valueSide(l, 0.58), null);
  assert.equal(valueSide(l, 0.53), null);
  const fake = { p: { R5: 0.53 }, overVotes: 3, underVotes: 1, voters: 4 };
  assert.equal(raceHighlights([l], 'R5', () => fake).length, 0);
  const strong = { p: { R5: 0.60 }, overVotes: 1, underVotes: 0, voters: 4 };
  const [h] = raceHighlights([l], 'R5', () => strong);
  assert.equal(h.side, 'over');
  assert.equal(h.overVotes, 1);
});

test('race highlights follow the board rules: one per player, game and market; no role change or uncertain status', () => {
  const chances = l => raceChances(l, {});
  const lines = [line({ line: 19.5, modelPOver: 0.9 }), line({ line: 20.5, modelPOver: 0.95 }),
    line({ playerId: 2, modelPOver: 0.95, roleChange: true }), line({ playerId: 3, modelPOver: 0.95, injuryStatus: 'day-to-day' })];
  const out = raceHighlights(lines, 'R1', chances);
  assert.equal(out.length, 1);
  assert.equal(out[0].shadow, 'R1');
  // 80% bookmaker: model 0.95 -> 0.59 at evens-ish 1.90 -> value 12%: highlighted; model 0.6 -> 0.52: not.
  assert.equal(raceHighlights([line({ modelPOver: 0.6 })], 'R3', chances).length, 0);
  assert.equal(resultSummary(out.map(l => ({ ...l, result: 'win', profit: 0.9 }))).wins, 1);
});

test('ranking and calibration helpers', () => {
  assert.equal(auc([{ p: 0.9, y: 1 }, { p: 0.1, y: 0 }]), 1);
  assert.equal(auc([{ p: 0.5, y: 1 }, { p: 0.5, y: 0 }]), 0.5);
  assert.equal(auc([{ p: 0.5, y: 1 }]), null);
  assert.ok(close(calibrationError([{ p: 0.75, y: 1 }, { p: 0.75, y: 0 }]), 0.25));
});

test('scoring compares every contestant on the same lines, against the bookmaker', () => {
  const mk = (i, y, model) => {
    const l = line({ playerId: i, fixtureId: `F${i}`, modelPOver: model });
    const c = raceChances(l, { seasonRows: [20, 21, 22, 19, 18].map(pts => ({ pts })) });
    return { ...l, day: '2026-12-17', prospective: true, modelVersion: 'best-v2', y, ...c };
  };
  const lines = [mk(1, 1, 0.7), mk(2, 0, 0.3), mk(3, 1, 0.6), mk(4, 0, 0.4), { ...mk(5, null, 0.5) }];
  const s = scoreContestants(lines);
  assert.equal(s.lines, 4);
  assert.equal(s.skipped, 1);
  const r1 = s.rows.find(r => r.id === 'R1');
  assert.ok(r1.vsBook.mean < 0);          // the model was right on every line here: better than the price
  assert.equal(r1.auc, 1);
  assert.equal(s.rows.find(r => r.id === 'book').vsBook, null);
  const sections = raceSummary([...lines, { ...mk(6, 1, 0.7), day: '2026-12-10', prospective: false }]);
  assert.deepEqual(sections.map(x => [x.prospective, x.period]), [[true, 'bwin'], [false, 'betano-1']]);
  const text = formatRaceReport({ since: RACE_SINCE, sections, boards: [] });
  assert.match(text, /tracking only, never shown as picks/);
  assert.match(text, /Retrospective replay \(does not count\): Betano/);
  assert.match(text, /unproven until tracking shows one/);
});

test('agreement table groups lines by how many boards highlight the same side', () => {
  const rows = agreementTable([
    { ...line(), p: { book: 0.5, R5: 0.6 }, y: 1, overVotes: 3, underVotes: 0, voters: 4 },
    { ...line({ playerId: 2 }), p: { book: 0.5, R5: 0.6 }, y: 0, overVotes: 3, underVotes: 0, voters: 4 },
    { ...line({ playerId: 3 }), p: { book: 0.5, R5: 0.5 }, y: 0, overVotes: 0, underVotes: 0, voters: 4 },
    { ...line({ playerId: 4 }), p: { book: 0.5, R5: 0.5 }, y: null, overVotes: 4, underVotes: 0, voters: 4 }   // not settled
  ]);
  assert.deepEqual(rows.map(r => [r.agreement, r.lines]), [['3/4 same side', 2], ['no board highlights', 1]]);
  assert.equal(rows[0].happened, 0.5);
});
