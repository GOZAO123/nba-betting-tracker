// Slovak Extraliga from TASR (NBA-55). Synthetic HTML only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { skTeam, parseTasrResults, articlePublished, parseListing, isCandidate, tasrGames, parseOfficial, checkOfficial, skGames, updateTasr } from '../hockey/sk-tasr.mjs';
import { regulationScore } from '../hockey/poisson-model.mjs';

const article = (body, t = '2026-12-13T17:42:00+01:00') => `<meta property="article:published_time" content="${t}"/><div>${body}</div>`;

test('club names map by city, whatever the sponsor or bookmaker spelling', () => {
  assert.equal(skTeam('HC MONACObet Banská Bystrica'), 'Banská Bystrica');
  assert.equal(skTeam('HC 05 Banska Bystrica'), 'Banská Bystrica');
  assert.equal(skTeam('Vlci Žilina'), 'Žilina');
  assert.equal(skTeam('MHk 32 Liptovsky Mikulas'), 'Liptovský Mikuláš');
  assert.equal(skTeam('HK Spisska Nova Ves'), 'Spišská Nová Ves');
  assert.equal(skTeam('HC Slovan Bratislava'), 'Slovan Bratislava');
  assert.equal(skTeam('HC Sparta Praha'), null);
});

test('TASR result lines: regulation, overtime, shootout, contradictions', () => {
  const html = article([
    'dohrávka 18. kola Tipsport ligy:<br>',
    'HC Slovan Bratislava - Vlci Žilina 3:1 (0:0, 1:1, 2:0)<br>',
    'HC MONACObet Bansk&aacute; Bystrica - HC Slovan Bratislava 4:5 pp (3:1, 1:3, 0:0 &ndash; 0:1)<br>',
    'HK Nitra - HC Slovan Bratislava 5:4 pp a sn\\r\\n(0:1, 2:0, 2:3 - 0:0, 1:0)<br>',
    'HC Košice - HK Poprad 4:2 (1:0, 1:1, 1:1)<br>', // periods do not add up
    'HC Sparta Praha - HC Kometa Brno 2:1 (1:0, 0:1, 1:0)<br>', // Czech: ignored
  ].join('\n'));
  const r = parseTasrResults(html);
  assert.equal(r.length, 4);
  assert.deepEqual(r[0], { home: 'Slovan Bratislava', away: 'Žilina', homeGoals: 3, awayGoals: 1, regHome: 3, regAway: 1, decidedIn: 'REG' });
  assert.deepEqual([r[1].decidedIn, r[1].regHome, r[1].regAway], ['OT', 4, 4]);
  assert.deepEqual([r[2].decidedIn, r[2].regHome, r[2].regAway, r[2].homeGoals], ['SO', 4, 4, 5]);
  assert.equal(r[3].decidedIn, null);
  assert.equal(articlePublished(html), Date.parse('2026-12-13T16:42:00Z'));
});

test('listing: article ids, oldest time, candidate slugs', () => {
  const l = parseListing('<a href="/sport/zilina-zdolala-trencin-31-v-28-kole/1016665-clanok.html?x=1">a</a><time dateTime="2026-12-17T06:40:00+01:00"></time><a href="/sport/colorado-si-poradilo/1016600-clanok.html">b</a><time dateTime="2026-12-14T15:18:00+01:00"></time>');
  assert.deepEqual(l.items.map((i) => i.id), ['1016665', '1016600']);
  assert.equal(l.oldest, Date.parse('2026-12-14T14:18:00Z'));
  assert.equal(isCandidate(l.items[0].slug), true);
  assert.equal(isCandidate(l.items[1].slug), false);
});

test('one game per report pair; disagreeing reports and the official page block settlement', () => {
  const t = Date.parse('2026-12-18T21:00:00Z');
  const base = { home: 'Nitra', away: 'Slovan Bratislava', homeGoals: 2, awayGoals: 3, regHome: 2, regAway: 3, decidedIn: 'REG' };
  const games = tasrGames([{ ...base, published: t }, { ...base, published: t + 36_000_000 }, { ...base, home: 'Poprad', away: 'Košice', published: t }, { ...base, home: 'Poprad', away: 'Košice', homeGoals: 3, published: t + 1000 }]);
  assert.equal(games.length, 2);
  assert.equal(games.find((g) => g.home === 'Nitra').conflict, undefined);
  assert.equal(games.find((g) => g.home === 'Poprad').conflict, true);
  const official = parseOfficial('<tr class="fn-tap-row "><td><span class="hidden-xs">\n<img src="x" alt="HK Nitra" title="HK Nitra"></span></td><td><span class="matchresult">2</span>\n<span class="nopadding">-</span>\n<span class="matchresult">4</span> 18.12.2026</td><td><span class="hidden-xs">\n<img src="y" alt="HC Slovan Bratislava"></span></td></tr>');
  assert.deepEqual(official, [{ home: 'Nitra', away: 'Slovan Bratislava', hg: 2, ag: 4, date: '2026-12-18' }]);
  assert.deepEqual(checkOfficial(games, official), { checked: 1, disagree: 1 });
  assert.equal(games.find((g) => g.home === 'Nitra').conflict, true);
  const pp = parseOfficial('<div class="szlh-match-box" data-status="results"><span class="szlh-date-day">18</span><span class="szlh-date-month">DECEMBER 2026</span><span class="szlh-box-score-num">7</span>:<span class="szlh-box-score-num">2</span><div class="szlh-box-teams-title">HK Poprad VS. HK Spišská Nová Ves</div></div>');
  assert.deepEqual(pp, [{ home: 'Poprad', away: 'Spišská Nová Ves', hg: 7, ag: 2, date: '2026-12-18' }]);
});

test('Betano fixtures are the schedule; TASR results settle them by clubs and date', () => {
  const start = Date.parse('2026-12-18T17:00:00Z');
  const tasr = [
    { home: 'Nitra', away: 'Slovan Bratislava', homeGoals: 2, awayGoals: 3, regHome: 2, regAway: 2, decidedIn: 'OT', firstSeen: start + 3 * 3_600_000 },
    { home: 'Košice', away: 'Poprad', homeGoals: 1, awayGoals: 0, regHome: 1, regAway: 0, decidedIn: 'REG', firstSeen: start - 20 * 86_400_000 },
    { home: 'Zvolen', away: 'Prešov', homeGoals: 3, awayGoals: 3, regHome: null, regAway: null, decidedIn: null, firstSeen: start - 5 * 86_400_000 },
  ];
  const fixtures = [
    { fixtureId: 'f1', startMs: start, home: 'HK Nitra', away: 'HC Slovan Bratislava' },
    { fixtureId: 'f2', startMs: start + 86_400_000, home: 'HC Kosice', away: 'HK Poprad' },
  ];
  const g = skGames(tasr, fixtures, start + 4 * 3_600_000);
  const byId = Object.fromEntries(g.map((x) => [x.id, x]));
  assert.equal(byId['SK-f1'].status, 'final');
  assert.deepEqual(regulationScore(byId['SK-f1']), { home: 2, away: 2 });
  assert.equal(byId['SK-f1'].homeName, 'HK Nitra');
  assert.equal(byId['SK-f2'].status, 'scheduled'); // the old Košice game is not this fixture
  assert.equal(byId['SK-f2'].home, 'Košice');
  assert.ok(g.some((x) => x.id.startsWith('SK-T-') && x.home === 'Košice' && x.status === 'final'));
  assert.ok(g.some((x) => x.home === 'Zvolen' && x.status === 'other'));
});

test('crawler reads each candidate article once and resumes the back-fill', async () => {
  const pages = {
    'https://www.teraz.sk/hokej': '<a href="/sport/hokej-tl-nitra-zdolala/2000002-clanok.html">x</a><a href="/sport/nhl-colorado/2000001-clanok.html">y</a><time dateTime="2026-12-18T20:00:00Z"></time>',
    'https://www.teraz.sk/hokej?p=2': '<a href="/sport/hokej-tl-nitra-zdolala/2000002-clanok.html">x</a>',
    'https://www.teraz.sk/hokej?p=1': '<time dateTime="2025-08-01T20:00:00Z"></time>',
    'https://www.teraz.sk/sport/hokej-tl-nitra-zdolala/2000002-clanok.html': article('HK Nitra - HC Slovan Bratislava 2:3 (1:1, 0:1, 1:1)', '2026-12-18T21:00:00Z'),
  };
  const asked = [];
  const getText = async (u) => { asked.push(u); if (!(u in pages)) throw new Error('404'); return pages[u]; };
  const c = await updateTasr({}, { getText, delayMs: 0, backfillTo: Date.parse('2025-09-01'), budgetMs: 60_000 });
  assert.equal(c.results.length, 1);
  assert.equal(asked.filter((u) => u.includes('2000001')).length, 0); // NHL slug never fetched
  assert.equal(c.backfillDone, true);
  const again = await updateTasr(c, { getText, delayMs: 0, backfillTo: 0, budgetMs: 0 });
  assert.equal(again.results.length, 1);
  assert.equal(asked.filter((u) => u.includes('2000002-clanok')).length, 1);
});

test('regular season only: no pre-season or play-off games', async () => {
  const { inSkRegular } = await import('../hockey/sk-tasr.mjs');
  assert.equal(inSkRegular(Date.parse('2026-08-21T19:00:00Z')), false);
  assert.equal(inSkRegular(Date.parse('2026-03-22T19:00:00Z')), false);
  assert.equal(inSkRegular(Date.parse('2026-01-10T19:00:00Z')), true);
  assert.equal(inSkRegular(Date.parse('2026-12-18T21:00:00Z')), true);
});

test('lower-league sides with a handful of games are dropped', async () => {
  const { skLeagueGames } = await import('../hockey/sk-tasr.mjs');
  const t = Date.parse('2026-10-01T19:00:00Z');
  const games = [];
  for (let i = 0; i < 12; i++) games.push({ home: i % 2 ? 'Nitra' : 'Poprad', away: i % 2 ? 'Poprad' : 'Nitra', firstSeen: t + i * 86_400_000 });
  games.push({ home: 'Skalica', away: 'Nitra', firstSeen: t }, { home: 'Nitra', away: 'Poprad', firstSeen: Date.parse('2026-08-20T19:00:00Z') });
  assert.equal(skLeagueGames(games).length, 12);
});
