// Hockey Tracker (NBA-50..54): parsers, regulation scores, model and freezing. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { regulationScore, fitModel, predictGame } from '../hockey/poisson-model.mjs';
import { parseNhlGame, parseLiigaGame, parseDelTeamPage, berlinToUtcMs } from '../hockey/sources.mjs';
import { slateDay, freezeForecasts, settle } from '../hockey/daily-run.mjs';

test('regulation score: OT and SO games were tied after 60 minutes', () => {
  assert.deepEqual(regulationScore({ homeGoals: 3, awayGoals: 2, decidedIn: 'REG' }), { home: 3, away: 2 });
  assert.deepEqual(regulationScore({ homeGoals: 3, awayGoals: 2, decidedIn: 'OT' }), { home: 2, away: 2 });
  assert.deepEqual(regulationScore({ homeGoals: 1, awayGoals: 2, decidedIn: 'SO' }), { home: 1, away: 1 });
  assert.equal(regulationScore({ homeGoals: 5, awayGoals: 2, decidedIn: 'OT' }), null); // contradictory
  assert.equal(regulationScore({ homeGoals: 3, awayGoals: 2, decidedIn: null }), null);
});

test('NHL and Liiga parsers', () => {
  const n = parseNhlGame({ id: 1, gameType: 2, gameState: 'OFF', gameScheduleState: 'OK', startTimeUTC: '2026-12-18T00:00:00Z',
    homeTeam: { abbrev: 'AAA', score: 4 }, awayTeam: { abbrev: 'BBB', score: 3 }, gameOutcome: { lastPeriodType: 'SO' } });
  assert.equal(n.decidedIn, 'SO'); assert.equal(n.status, 'final'); assert.equal(n.home, 'AAA');
  assert.equal(parseNhlGame({ id: 2, gameType: 1 }), null); // preseason
  const l = parseLiigaGame({ id: 5, season: 2027, start: '2026-12-18T16:30:00Z', ended: true, started: true,
    finishedType: 'ENDED_DURING_EXTENDED_GAME_TIME', homeTeam: { teamName: 'X', goals: 2 }, awayTeam: { teamName: 'Y', goals: 3 } });
  assert.equal(l.decidedIn, 'OT'); assert.deepEqual(regulationScore(l), { home: 2, away: 2 });
});

test('DEL team page parser and Berlin time', () => {
  const row = (date, h, a, score) => `<tr><td class="team-result__date">${date}</td><td class="team-result__vs">
    <h6 class="team-meta__name">${h}</h6><h6 class="team-meta__name">${a}</h6>${score}</td></tr>`;
  const html = row('06.12.2026', 'Team A', 'Team B', '<span class="team-result__score team-result__score--win">5</span> - <span class="team-result__score ">4</span> (OT)')
    + row('18.12.2026 19:30', 'Team B', 'Team C', '');
  const [g1, g2] = parseDelTeamPage(html, { nowMs: Date.parse('2026-12-10T12:00:00Z') });
  assert.equal(g1.decidedIn, 'OT'); assert.equal(g1.homeGoals, 5); assert.equal(g1.status, 'final');
  assert.equal(g2.status, 'scheduled'); assert.equal(new Date(g2.startMs).toISOString(), '2026-12-18T18:30:00.000Z');
  assert.equal(new Date(berlinToUtcMs(2026, 7, 1, 19, 30)).toISOString(), '2026-07-01T17:30:00.000Z'); // summer time
});

test('DEL: a score shown during the game is not the final (23 Dec: settled at the 2nd intermission)', () => {
  const html = `<tr><td class="team-result__date">23.12.2026 19:30</td><td class="team-result__vs"><h6 class="team-meta__name">Adler Mannheim</h6>
    <h6 class="team-meta__name">Straubing Tigers</h6><span class="team-result__score">2</span> - <span class="team-result__score">0</span></td></tr>`;
  const at = (iso) => parseDelTeamPage(html, { nowMs: Date.parse(iso) })[0];
  assert.deepEqual([at('2026-12-23T19:30:00Z').status, at('2026-12-23T19:30:00Z').homeGoals, at('2026-12-23T19:30:00Z').decidedIn], ['live', null, null]);   // mid-game (face-off 18:30 UTC)
  assert.equal(at('2026-12-23T21:29:00Z').status, 'live');
  assert.deepEqual([at('2026-12-23T21:31:00Z').status, at('2026-12-23T21:31:00Z').homeGoals], ['final', 2]);
  assert.equal(at('2026-12-23T17:00:00Z').status, 'scheduled'); // two numbers before face-off: a placeholder, not final (27 Dec)
});

test('slate day rolls over at 06:00 Lisbon', () => {
  assert.equal(slateDay(Date.parse('2026-12-19T00:30:00Z')), '2026-12-18');
  assert.equal(slateDay(Date.parse('2026-12-19T06:30:00Z')), '2026-12-19');
});

function synthetic() {
  // Deterministic league: team S scores more, team W less.
  const teams = ['S', 'M1', 'M2', 'W'];
  const strength = { S: 0.4, M1: 0, M2: 0, W: -0.4 };
  const games = []; let seed = 7;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const pois = (lam) => { let k = 0, p = Math.exp(-lam), s = p; const u = rnd(); while (u > s) { k++; p *= lam / k; s += p; } return k; };
  let t = Date.parse('2026-10-01T18:00:00Z');
  for (let r = 0; r < 30; r++) for (const h of teams) for (const a of teams) if (h !== a) {
    const hg = pois(Math.exp(1 + 0.1 + strength[h] - strength[a])), ag = pois(Math.exp(1 + strength[a] - strength[h]));
    games.push({ id: `g${games.length}`, league: 'T', home: h, away: a, startMs: (t += 3600_000), homeGoals: hg, awayGoals: ag, decidedIn: 'REG', status: 'final' });
  }
  return games;
}

test('model ranks a strong team above a weak one and probabilities add up', () => {
  const games = synthetic();
  const m = fitModel(games, Date.parse('2027-06-01'));
  assert.ok(m.ok);
  assert.ok(m.att.S > m.att.W);
  const p = predictGame(m, 'S', 'W');
  const sum = p.regulation.home + p.regulation.draw + p.regulation.away;
  assert.ok(Math.abs(sum - 1) < 1e-9);
  assert.ok(p.regulation.home > p.regulation.away);
  assert.ok(p.over[4.5] > p.over[5.5] && p.over[5.5] > p.over[6.5]);
  assert.equal(predictGame(m, 'S', 'Unknown'), null);
});

test('freezing only takes unstarted games of the slate and never rewrites a frozen one', () => {
  const games = synthetic();
  const now = Date.parse('2027-06-01T10:00:00Z');
  const models = { T: fitModel(games, now) };
  const upcoming = [
    { id: 'u1', league: 'T', home: 'S', away: 'W', startMs: Date.parse('2027-06-01T17:00:00Z'), status: 'scheduled' },
    { id: 'u2', league: 'T', home: 'M1', away: 'M2', startMs: Date.parse('2027-06-01T09:00:00Z'), status: 'scheduled' }, // already started
    { id: 'u3', league: 'T', home: 'M1', away: 'W', startMs: Date.parse('2027-06-02T17:00:00Z'), status: 'scheduled' }, // next slate
  ];
  const first = freezeForecasts({ games: upcoming, models, now, existing: [] });
  assert.deepEqual(first.added.map((f) => f.id), ['u1']);
  const tampered = { ...first.forecasts[0], regulation: { home: 1, draw: 0, away: 0 } };
  const second = freezeForecasts({ games: upcoming, models, now: now + 3600_000, existing: [tampered] });
  assert.equal(second.added.length, 0);
  assert.equal(second.forecasts[0].regulation.home, 1);
});

test('settlement fails closed', () => {
  const f = { regulation: { home: 0.5, draw: 0.2, away: 0.3 }, baseline: { regulation: { home: 0.4, draw: 0.2, away: 0.4 } } };
  assert.equal(settle(f, undefined).state, 'pending');
  assert.equal(settle(f, { status: 'scheduled' }).state, 'pending');
  assert.equal(settle(f, { status: 'other' }).state, 'void');
  assert.equal(settle(f, { status: 'final', homeGoals: 4, awayGoals: 1, decidedIn: 'OT' }).state, 'void');
  const s = settle(f, { status: 'final', homeGoals: 3, awayGoals: 2, decidedIn: 'SO' });
  assert.equal(s.outcome, 'draw'); assert.equal(s.total, 4);
});

test('NHL box score goalie extraction keeps who started', async () => {
  const { goaliesFromBoxscore } = await import('../hockey/backfill-nhl.mjs');
  const g = goaliesFromBoxscore({ homeTeam: { sog: 30 }, awayTeam: { sog: 25 }, playerByGameStats: {
    homeTeam: { goalies: [{ playerId: 1, name: { default: 'A. Goalie' }, starter: true, toi: '60:00', shotsAgainst: 25, saves: 23, goalsAgainst: 2 }] },
    awayTeam: { goalies: [{ playerId: 2, starter: true, toi: '40:00' }, { playerId: 3, starter: false, toi: '20:00' }] } } });
  assert.equal(g.home[0].starter, true); assert.equal(g.away.length, 2); assert.equal(g.homeSog, 30);
});

test('backtest helpers: MoneyPuck parsing, starter choice, probabilities, calibration', async () => {
  const bt = await import('../hockey/backtest.mjs');
  const xg = bt.moneypuckXg(bt.parseCsv('team,gameId,situation,xGoalsFor,xGoalsAgainst\nL.A,2023020001,all,3.1,2.2\nL.A,2023020001,5on5,2.0,1.5\nEDM,2023020001,all,2.2,3.1\n'));
  assert.deepEqual(xg.get('NHL-2023020001').LAK, { xgf: 3.1, xga: 2.2 });
  assert.equal(bt.starterOf([{ id: 1, toi: '10:00' }, { id: 2, toi: '50:00' }]).id, 2);
  assert.equal(bt.starterOf([{ id: 1, starter: true, toi: '10:00' }, { id: 2, toi: '50:00' }]).id, 1);
  const p = bt.probs(3.2, 2.8, 1.2);
  assert.ok(Math.abs(p.home + p.draw + p.away - 1) < 1e-9 && p.home > p.away && p.over55 > 0 && p.over55 < 1);
  const rows = [{ p: { home: 0.3, draw: 0.2, away: 0.5 }, outcome: 'home' }, { p: { home: 0.3, draw: 0.2, away: 0.5 }, outcome: 'away' }];
  const c = bt.calibration(rows);
  assert.equal(c.reduce((s, b) => s + b.n, 0), 6);
});

test('NHL v1: expected-goals mix, MoneyPuck slimming and back-to-back adjustment', async () => {
  const { slimMoneypuck } = await import('../hockey/daily-run.mjs');
  const { NHL_V1 } = await import('../hockey/poisson-model.mjs');
  const xg = slimMoneypuck('team,season,gameId,situation,xGoalsFor,xGoalsAgainst\nTBL,2024,2024020001,all,1,2\nTBL,2026,2026020001,all,3.5,2.5\nTBL,2026,2026020001,5on5,2,2\n', 2025);
  assert.equal(xg.size, 1); assert.equal(xg.get('NHL-2026020001').TBL.xgf, 3.5);
  const games = []; let t = Date.parse('2026-10-05T23:00:00Z');
  for (let i = 0; i < 60; i++) games.push({ home: i % 2 ? 'A' : 'B', away: i % 2 ? 'B' : 'A', startMs: (t += 86_400_000), homeGoals: 3, awayGoals: 2, decidedIn: 'REG', xgHome: 3, xgAway: 2 });
  const m = fitModel(games, t + 86_400_000, NHL_V1);
  assert.equal(m.version, 'hockey-nhl-v1');
  const fresh = predictGame(m, 'A', 'B'), tiredHome = predictGame(m, 'A', 'B', undefined, { home: -0.1, away: 0.1 });
  assert.ok(tiredHome.regulation.home < fresh.regulation.home);
});

test('Czech Extraliga: period scores give the exact 60-minute result', async () => {
  const { parseCzPage } = await import('../hockey/sources.mjs');
  const game = (id, home, away, scoreH, scoreA, label, periods, when, future = false) => `<div class="match-infoContainer">
    <a href="/zapas/${id}" class="match-team"><h3 class="shortName">${home}</h3></a>
    <a href="/zapas/${id}" class="match-scoreContainer"><div class="match-score${future ? ' future-match' : ''}">${scoreH}</div>
      <div class="match-date"><p class="match-date__result">${label}</p><p class="match-date__result">${periods}</p><p class="match-date__time">${when} • 17:30</p></div>
      <div class="match-score${future ? ' future-match' : ''}">${scoreA}</div></a>
    <a href="/zapas/${id}" class="match-team"><h3 class="shortName">${away}</h3></a></div>
    <div class="match-tabsContainer">`;
  const html = game(1, 'A', 'B', 3, 2, 'Po prodloužení', '1:0, 0:1, 1:1 - 1:0', '2. 12. 2026')
    + game(2, 'C', 'D', 4, 1, 'Konec', '2:0, 1:1, 1:0', '3. 12. 2026')
    + game(3, 'E', 'F', 0, 0, '', '', '20. 12. 2026', true);
  const [ot, reg, fut] = parseCzPage(html);
  assert.deepEqual([ot.regHome, ot.regAway, ot.decidedIn, ot.homeGoals], [2, 2, 'OT', 3]);
  assert.deepEqual(regulationScore(ot), { home: 2, away: 2 });
  assert.deepEqual([reg.regHome, reg.regAway, reg.decidedIn], [4, 1, 'REG']);
  assert.equal(fut.status, 'scheduled');
  assert.equal(new Date(reg.startMs).toISOString(), '2026-12-03T16:30:00.000Z');
});

test('Betano prices: regulation markets read, fixtures matched only when unique', async () => {
  const { readFixtures, matchFixtures, marginFree, nameMatch } = await import('../hockey/prices.mjs');
  const book = (p1, px, p2) => ({ 'betano.pt': { markets: { 153: { outcomes: { 153: { players: { 0: { price: p1 } } }, 154: { players: { 0: { price: px } } }, 155: { players: { 0: { price: p2 } } } } },
    1526: { outcomes: { 1526: { players: { 0: { price: 1.9 } } }, 1527: { players: { 0: { price: 1.85 } } } } } } } });
  const participants = { 1: 'Adler Mannheim', 2: 'Lowen Frankfurt', 3: 'Red Bull Munich', 4: 'Iserlohn Roosters', 9: 'Somebody' };
  const fx = readFixtures([
    { fixtureId: 'a', tournamentId: 225, startTime: '2026-12-18T18:30:00Z', participant1Id: 1, participant2Id: 2, bookmakerOdds: book(1.5, 4.5, 5) },
    { fixtureId: 'b', tournamentId: 225, startTime: '2026-12-18T18:30:00Z', participant1Id: 4, participant2Id: 3, bookmakerOdds: book(3, 4, 2) },
    { fixtureId: 'c', tournamentId: 999, startTime: '2026-12-18T18:30:00Z', participant1Id: 9, participant2Id: 9, bookmakerOdds: book(2, 3, 4) },
  ], participants);
  assert.equal(fx.length, 2); assert.equal(fx[0].odds.p1, 1.5); assert.equal(fx[0].odds.u55, 1.85);
  assert.ok(nameMatch('Löwen Frankfurt', 'Lowen Frankfurt') > 0);
  assert.ok(nameMatch('EHC Red Bull München', 'Red Bull Munich') > 0);
  const forecasts = [
    { id: 'm', league: 'DEL', start: '2026-12-18T18:30:00Z', home: 'Adler Mannheim', away: 'Löwen Frankfurt' },
    { id: 'i', league: 'DEL', start: '2026-12-18T18:30:00Z', home: 'Iserlohn Roosters', away: 'EHC Red Bull München' },
    { id: 'x', league: 'DEL', start: '2026-12-18T18:30:00Z', home: 'Unknown A', away: 'Unknown B' },
  ];
  const m = matchFixtures(forecasts, fx);
  assert.equal(m.get('m').fixtureId, 'a'); assert.equal(m.get('i').fixtureId, 'b'); assert.equal(m.has('x'), false);
  const mf = marginFree({ p1: 2, px: 4, p2: 4 });
  assert.ok(Math.abs(mf.home + mf.draw + mf.away - 1) < 1e-9 && mf.margin === 0);
});

test('ICE Hockey League / Metal Ligaen parser uses the period scores', async () => {
  const { parseEspMatch, fetchEspSeason } = await import('../hockey/sources.mjs');
  const per = (a, b) => ({ score_home: a, score_guest: b });
  const base = { id: 1, season: '2025', start_date: '2026-01-10 19:15:00', league_part_name: 'ICEHL 2025/26', home: { name: 'Black Wings Linz' }, guest: { name: 'EC Red Bull Salzburg' } };
  const so = parseEspMatch({ ...base, status: 'AFTER_MATCH', results: { extra_time: true, shooting: true, contumacy: false, score: { final: per(3, 2), first_period: per(0, 0), second_period: per(1, 2), third_period: per(1, 0), overtime: per(0, 0), shootout: per(1, 0) } } }, 'ICEHL');
  assert.deepEqual([so.regHome, so.regAway, so.decidedIn, so.status, so.homeGoals], [2, 2, 'SO', 'final', 3]);
  assert.deepEqual(regulationScore(so), { home: 2, away: 2 });
  assert.equal(so.startMs, Date.UTC(2026, 0, 10, 18, 15)); // CET
  const reg = parseEspMatch({ ...base, id: 2, status: 'AFTER_MATCH', results: { extra_time: false, shooting: false, contumacy: false, score: { final: per(4, 1), first_period: per(1, 0), second_period: per(2, 1), third_period: per(1, 0) } } }, 'DK');
  assert.deepEqual([reg.league, reg.id, reg.decidedIn, reg.regHome, reg.regAway], ['DK', 'DK-2025-2', 'REG', 4, 1]);
  const awarded = parseEspMatch({ ...base, id: 3, status: 'AFTER_MATCH', results: { contumacy: true, score: { final: per(5, 0) } } }, 'DK');
  assert.equal(awarded.status, 'other'); // forfeits never settle
  const future = parseEspMatch({ ...base, id: 4, status: 'BEFORE_MATCH', results: { score: {} } }, 'ICEHL');
  assert.deepEqual([future.status, future.homeGoals, future.decidedIn], ['scheduled', null, null]);
  const fetchImpl = async () => ({ ok: true, json: async () => ({ matches: [{ ...base, id: 5, status: 'BEFORE_MATCH', results: {} }, { ...base, id: 6, league_part_name: 'ICEHL 2025/26 - Playoff', status: 'BEFORE_MATCH', results: {} }] }) });
  assert.deepEqual((await fetchEspSeason('ICEHL', 2025, { fetchImpl })).map((g) => g.id), ['ICEHL-2025-5']); // playoffs dropped
});

test('SHL parser: overtime and shootout games were level after 60 minutes', async () => {
  const { parseShlGame } = await import('../hockey/sources.mjs');
  const g = (h, a, extra = {}) => ({ uuid: 'u1', rawStartDateTime: '2025-09-13T16:00:00.000Z', state: 'post-game', overtime: false, shootout: false,
    homeTeamInfo: { names: { long: 'Färjestad BK', short: 'Färjestad' }, score: h }, awayTeamInfo: { names: { long: 'Rögle BK' }, score: a }, ...extra });
  const ot = parseShlGame(g(3, 2, { overtime: true }));
  assert.deepEqual([ot.home, ot.away, ot.regHome, ot.regAway, ot.decidedIn, ot.status], ['Färjestad BK', 'Rögle BK', 2, 2, 'OT', 'final']);
  assert.equal(parseShlGame(g(2, 3, { shootout: true })).decidedIn, 'SO');
  assert.deepEqual(regulationScore(parseShlGame(g(5, 1))), { home: 5, away: 1 });
  assert.equal(parseShlGame(g(4, 1, { overtime: true })).status, 'other'); // contradictory record fails closed
  assert.equal(parseShlGame(g(2, 2)).status, 'other');
  assert.equal(parseShlGame(g(null, null, { state: 'pre-game' })).status, 'scheduled');
});

test('bookmaker names for the new leagues match', async () => {
  const { nameMatch } = await import('../hockey/prices.mjs');
  assert.ok(nameMatch('HCB Südtirol Alperia', 'HC Bolzano-Bozen Foxes') > 0);
  assert.ok(nameMatch('EC iDM Wärmepumpen VSV', 'EC Villacher SV') > 0);
  assert.ok(nameMatch('Sønderjyske Ishockey', 'SonderjyskE Ishockey') >= 2);
  assert.ok(nameMatch('Timrå IK', 'Timraa IK') > 0);
  assert.ok(nameMatch('Örebro Hockey', 'HC Orebro') > 0);
  assert.equal(nameMatch('Herning Blue Fox', 'Odense Bulldogs'), 0);
  // 20 Dec: two games lost their Betano price to names; "Hockey" alone no longer links teams.
  assert.ok(nameMatch('FTC-Telekom', 'Ferencvaros-Esmtk') > 0);
  assert.ok(nameMatch('Hr. Králové', 'Mountfield HK') > 0);
  assert.equal(nameMatch('Örebro Hockey', 'Lulea Hockey'), 0);
  assert.equal(nameMatch('KalPa', 'KalPa Hockey'), 2);
});

test('National League parser: regular season only, 60-minute score from the overtime flags', async () => {
  const { parseNlaGame, fetchNlaSeason } = await import('../hockey/sources.mjs');
  const g = (id, h, a, extra = {}) => ({ gameId: id, homeTeamName: 'HC Davos', awayTeamName: 'SC Rapperswil-Jona Lakers', homeTeamId: '101060', awayTeamId: '103140',
    date: '2026-12-19T18:45:00+00:00', status: 'finished', homeTeamResult: h, awayTeamResult: a, isOvertime: false, isShootout: false, isExhibition: false, ...extra });
  const so = parseNlaGame(g('20271105000350', 3, 2, { isOvertime: true, isShootout: true }));
  assert.deepEqual([so.id, so.regHome, so.regAway, so.decidedIn, so.status, so.startMs], ['NLA-20271105000350', 2, 2, 'SO', 'final', Date.parse('2026-12-19T18:45:00Z')]);
  assert.equal(so.homeLogo, 'https://www.nationalleague.ch/api/teams/101060/logo');
  assert.equal(parseNlaGame(g('20271105000351', 2, 3, { isOvertime: true })).decidedIn, 'OT');
  assert.deepEqual(regulationScore(parseNlaGame(g('20271105000352', 6, 3))), { home: 6, away: 3 });
  assert.equal(parseNlaGame(g('20271105000353', 5, 1, { isOvertime: true })).status, 'other'); // contradictory: fails closed
  assert.equal(parseNlaGame(g('20271105000354', null, null, { status: 'beforeStartOfPlay' })).status, 'scheduled');
  assert.equal(parseNlaGame(g('20271105000355', 1, 1, { status: 'secondThirdRunning' })).status, 'live');
  assert.equal(parseNlaGame(g('20261105000367', 3, 1)), null); // playoffs
  assert.equal(parseNlaGame(g('20270009251025', 2, 3, { isExhibition: true })), null); // friendlies
  let asked;
  const fetchImpl = async (url) => { asked = url; return { ok: true, json: async () => [g('20261105000001', 4, 2), g('20261105000400', 1, 0)] }; };
  assert.deepEqual((await fetchNlaSeason(2025, { fetchImpl })).map((x) => x.id), ['NLA-20261105000001']);
  assert.equal(asked, 'https://www.nationalleague.ch/api/games?lang=de-CH&season=2026'); // 2025-26 is the site's 2026
});

test('Betano Swiss team names match the National League names', async () => {
  const { nameMatch } = await import('../hockey/prices.mjs');
  const pairs = [['EHC Biel-Bienne', 'EHC Biel'], ['Fribourg-Gottéron', 'HC Fribourg-Gotteron'], ['Lausanne HC', 'HC Lausanne'], ['SCL Tigers', 'SCL Tigers Langnau'],
    ['ZSC Lions', 'ZSC Lions Zurich'], ['HC Ajoie', 'HC Ajoie Porrentruy'], ['Genève-Servette HC', 'Geneve-Servette HC'], ['HC Ambri-Piotta', 'HC Ambri-Piotta']];
  for (const [a, b] of pairs) assert.ok(nameMatch(a, b) > 0, `${a} / ${b}`);
  assert.equal(nameMatch('HC Davos', 'HC Lugano'), 0);
});

test('freezeForecasts skips a league that has no model this run (site failed, saved copy used)', async () => {
  const { freezeForecasts } = await import('../hockey/daily-run.mjs');
  const now = Date.parse('2026-12-27T10:00:00Z');
  const g = { league: 'CZ', id: 'CZ-1', status: 'scheduled', startMs: Date.parse('2026-12-27T16:30:00Z'), startTimeKnown: true, home: 'A', away: 'B' };
  const r = freezeForecasts({ games: [g], models: {}, now, existing: [] });
  assert.equal(r.added.length, 0);
});

test('DEL: a score shown before the start (no time yet) is a placeholder, not a live game (27 Dec)', async () => {
  const { parseDelTeamPage } = await import('../hockey/sources.mjs');
  const row = (date, s1, s2) => `<tr><td class="team-result__date">${date}</td><td><h6 class="team-meta__name">Augsburger Panther</h6></td><td class="team-result__vs"><span class="team-result__score">${s1}</span><span class="team-result__score">${s2}</span></td><td><h6 class="team-meta__name">Nürnberg Ice Tigers</h6></td></tr>`;
  const now = Date.parse('2026-12-27T13:12:00Z');
  const [g] = parseDelTeamPage(row('27.12.2026', 0, 0), { nowMs: now });
  assert.equal(g.status, 'scheduled');
  assert.equal(g.startTimeKnown, false);
  // the same row after the assumed start is a live game; 3 hours later it is final
  assert.equal(parseDelTeamPage(row('27.12.2026', 1, 0), { nowMs: Date.parse('2026-12-27T19:00:00Z') })[0].status, 'live');
  assert.equal(parseDelTeamPage(row('27.12.2026', 3, 2), { nowMs: Date.parse('2026-12-27T22:00:00Z') })[0].status, 'final');
});
