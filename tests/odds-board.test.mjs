import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactCatalogue, readBetanoLines, displayName, normaliseName } from '../odds/betano-lines.mjs';
import { usGameDate, buildBoard, formatBoard } from '../odds/daily-board.mjs';
import { fitBestModel, forecastUpcoming } from '../odds/best-model.mjs';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { season, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

// SYNTHETIC catalogue and odds in the OddsPapi shapes (ids and prices invented).
const def = (marketId, marketName, handicap, extra = {}) => ({
  marketId, marketName, handicap, playerProp: true, sportId: 11, period: 'result',
  outcomes: [{ outcomeId: marketId, outcomeName: 'Over' }, { outcomeId: marketId + 1, outcomeName: 'Under' }], ...extra
});
const CATALOGUE = [
  def(900100, 'Over Under Player Points (incl. overtime)', 24.5),
  def(900200, 'Over Under Player Points + Assists + Rebounds (incl. overtime)', 30.5),
  def(900300, 'Over Under Player Points First Quarter', 6.5, { period: 'p1' }),          // not full game
  def(900400, 'Over Under Player Points (incl. overtime)', 20),                            // not a half point
  def(900500, 'Over Under Player Steals (incl. overtime)', 1.5),                           // not our market
  def(900600, 'Over Under Player Rebounds (incl. overtime)', 7.5), def(900600, 'Over Under Player Rebounds (incl. overtime)', 8.5)
];
const entry = (price, extra = {}) => ({ '777': { playerName: 'Tester, Alpha', price, active: true, changedAt: '2099-12-01T10:00:00Z', ...extra } });
const ODDS = [{
  fixtureId: 'idX', statusId: 0, startTime: '2099-12-02T00:30:00.000Z', participant1Id: 1, participant2Id: 2,
  bookmakerOdds: { 'betano.pt': { markets: {
    900100: { outcomes: { 900100: { players: entry(1.8) }, 900101: { players: entry(1.95) } } },
    900200: { outcomes: { 900200: { players: entry(1.75, { active: false }) }, 900201: { players: entry(1.75) } } },
    900300: { outcomes: { 900300: { players: entry(1.9) } } },
    900600: { outcomes: { 900600: { players: entry(1.9) } } },
    123456: { outcomes: { 1: { players: { 0: { playerName: null, price: 1.9 } } } } }
  } } }
}, { fixtureId: 'live', statusId: 1, startTime: '2099-12-01T00:30:00.000Z', bookmakerOdds: { 'betano.pt': { markets: {
  900100: { outcomes: { 900100: { players: entry(1.5) } } } } } } }];

test('the catalogue keeps only full-game half-point lines of our markets, and drops ambiguous IDs', () => {
  const compact = compactCatalogue(CATALOGUE);
  assert.deepEqual(Object.keys(compact.markets).sort(), ['900100', '900200']);
  assert.deepEqual(compact.markets['900100'], { market: 'PTS', line: 24.5, sides: { 900100: 'over', 900101: 'under' } });
});

test('lines are read with both prices, open flags and margin; started games and other markets are skipped', () => {
  const { lines, unknownMarketIds } = readBetanoLines(ODDS, compactCatalogue(CATALOGUE));
  assert.equal(lines.length, 2);
  const pts = lines.find(l => l.market === 'PTS');
  assert.equal(pts.playerName, 'Alpha Tester');
  assert.equal(pts.line, 24.5);
  assert.equal(pts.over, 1.8);
  assert.equal(pts.under, 1.95);
  assert.ok(Math.abs(pts.margin - (1 / 1.8 + 1 / 1.95 - 1)) < 1e-12);
  assert.equal(lines.find(l => l.market === 'PRA').active, false);
  assert.deepEqual(unknownMarketIds, ['123456', '900300', '900600']);
});

test('names and dates', () => {
  assert.equal(displayName('Johnson, Jalen'), 'Jalen Johnson');
  assert.equal(normaliseName('Nikola Jokić'), 'nikola jokic');
  assert.equal(normaliseName("De'Aaron Fox"), 'de aaron fox');
  assert.equal(normaliseName('Jaren Jackson Jr.'), 'jaren jackson');
  assert.equal(usGameDate('2026-12-09T00:00:00.000Z'), '2026-12-08');
  assert.equal(usGameDate('2026-12-09T03:30:00.000Z'), '2026-12-08');
  assert.equal(usGameDate('2026-12-25T17:00:00.000Z'), '2026-12-25');
});

test('the board fits the model once, forecasts matched players and highlights at most one line per market', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nba-board-'));
  try {
    const s = openBoxScoreStore(join(dir, 'h.sqlite'));
    for (const [start, seasonId] of [['2096-10-20', '22096'], ['2097-10-20', '22097'], ['2098-10-20', '22098'], ['2099-10-20', '22099']]) {
      const lines = season({ games: 30, start }).map(row => ({ ...row, SEASON_ID: seasonId,
        PLAYER_NAME: row.PLAYER_ID === 1990100001 ? 'Alpha Tester' : 'Beta Tester',
        GAME_ID: '00' + seasonId.slice(3) + row.GAME_ID.slice(4) }));
      const data = payload(lines);
      s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    }
    const model = fitBestModel(s, { fitSeason: 2099 });
    assert.ok(model.markets.PTS.variants.noInjuryInfo && model.markets.PTS.variants.withAbsences);
    const f = forecastUpcoming(s, model, { playerId: 1990100001, teamId: 1990000001, opponentId: 1990000002, gameDate: '2100-01-05' });
    assert.equal(f.variant, 'noInjuryInfo');
    assert.ok(f.markets.PTS.forecast > 0);
    const p = f.markets.PTS.pOver(f.markets.PTS.forecast + 20);
    assert.ok(p >= 0 && p < 0.5);
    const { lines } = readBetanoLines(ODDS, compactCatalogue(CATALOGUE));
    const board = buildBoard(s, model, lines.map(l => ({ ...l, startTime: '2100-01-06T00:30:00.000Z' })), { minValue: -1 });
    const bwin = buildBoard(s, model, lines.map(l => ({ ...l, bookmaker: 'bwin.pt', startTime: '2100-01-06T00:30:00.000Z' })), { minValue: -1 });
    // NBA-40 review (24 Dec): research only marks the old rule's picks but highlights nothing.
    const research = buildBoard(s, model, lines.map(l => ({ ...l, startTime: '2100-01-06T00:30:00.000Z' })), { minValue: -1, researchOnly: true });
    assert.equal(research.researchOnly, true);
    assert.equal(research.highlighted, 0);
    assert.equal(research.rows.filter(r => r.highlight).length, 0);
    assert.equal(research.rows.filter(r => r.ruleMatch).length, 1);
    assert.equal(board.researchOnly, undefined);
    s.close();
    assert.equal(bwin.bookmaker, 'bwin.pt');
    assert.ok(bwin.assumptions.some(a => a.includes("bwin.pt's margin-free price")));
    assert.ok(!bwin.assumptions.some(a => a.includes('Betano')));
    assert.match(formatBoard(bwin), /bwin\.pt NBA board/);
    assert.equal(board.openLines, 1);                 // the PRA line is closed
    assert.equal(board.players, 1);
    assert.equal(board.rows.filter(r => r.highlight).length, 1);
    assert.equal(board.rows[0].gameDate, '2100-01-05');
    assert.match(formatBoard(board), /Betano NBA board/);
    // NBA-46: the board and its note name the bookmaker whose prices it uses.
    assert.equal(board.bookmaker, lines[0].bookmaker);
    assert.ok(board.assumptions.some(a => a.includes("Betano's margin-free price")));
    const row = board.rows[0];
    assert.ok(Math.abs(row.marketPOver - (1 / 1.8) / (1 / 1.8 + 1 / 1.95)) < 1e-12);
    assert.ok(Math.abs(row.pOver - (0.5 * row.modelPOver + 0.5 * row.marketPOver)) < 1e-12);
    s2: {
      const s2 = openBoxScoreStore(join(dir, 'h.sqlite'));
      const marketOnly = buildBoard(s2, model, lines.map(l => ({ ...l, startTime: '2100-01-06T00:30:00.000Z' })), { modelWeight: 0 });
      assert.equal(marketOnly.highlighted, 0);       // Betano's own price never shows value after its margin
      const shifted = lines.map(l => ({ ...l, startTime: '2100-01-06T00:30:00.000Z' }));
      const out = buildBoard(s2, model, shifted, { injuries: [{ name: 'Alpha Tester', status: 'out' }, { name: 'Nobody Known', status: 'out' }] });
      assert.equal(out.rows[0].note, 'listed out');
      assert.equal(out.rows[0].forecast, null);
      assert.deepEqual(out.listedOut, ['Alpha Tester']);
      assert.deepEqual(out.injuryReport.unmatched, ['Nobody Known']);
      const gtd = buildBoard(s2, model, shifted, { minValue: -1, injuries: [{ name: 'Alpha Tester', status: 'day-to-day' }] });
      assert.equal(gtd.rows[0].variant, 'withAbsences');
      assert.equal(gtd.highlighted, 0);            // uncertain status: never highlighted
      assert.deepEqual(gtd.uncertainPlayers, ['Alpha Tester (day-to-day)']);
      s2.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
