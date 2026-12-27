// NBA-29: browser smoke test of the live app shell (index.html) in headless Chrome.
// Firebase, ESPN and logos are faked; no network request leaves the browser. SYNTHETIC data.
// Catches the failure that matters most: a script error that leaves the app blank.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fixture = JSON.parse(readFileSync(join(root, 'tests/fixtures/app-smoke-data.json'), 'utf8'));
const require = createRequire(import.meta.url);
let chromium = null;
for (const name of ['playwright-core', 'playwright']) {
  try { ({ chromium } = require(name)); break; } catch { /* try the next one */ }
}
const executablePath = process.env.CHROME_PATH || ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync);
const skip = !chromium ? 'Playwright is not installed' : false;

const DAY = fixture.day;
const boardDoc = { schemaVersion: 2, day: DAY, snapshotTakenAt: '2026-12-10T23:20:00Z', morningTakenAt: '2026-12-10T11:00:00Z',
  modelVersion: 'best-v2', modelWeight: 0.5, minValue: 0.03, openLines: 5, players: 4, highlighted: 4, averageMargin: 0.14,
  assumptions: ['Probabilities are 50% model and 50% Betano.'], listedOut: [], uncertainPlayers: ['Unsure One (day-to-day)', 'Unsure Two (questionable)'], roleChangePlayers: ['Role Changer'], highlightResults: { won: 0, lost: 0 },
  rows: fixture.rows, morningHighlights: [] };
const data = { [`users/U1/researchBoards/days`]: { schemaVersion: 2, days: [{ day: DAY, won: 0, lost: 0, openLines: 5, highlighted: 4 }, { day: '2026-12-09', won: 0, lost: 0, openLines: 5, highlighted: 0 }] },
  [`users/U1/researchBoards/${DAY}`]: boardDoc,
  // NBA-40 review (24 Dec): a research-only board marks no highlights.
  [`users/U1/researchBoards/2026-12-09`]: { ...boardDoc, day: '2026-12-09', researchOnly: true, highlighted: 0, rows: fixture.rows.map(r => ({ ...r, h: false })) },
  [`users/U1/researchBoards/tracking`]: { schemaVersion: 1, updatedAt: '2026-12-10T23:21:00Z', days: [DAY], summary: {} },
  // Results tab: 3 nights x 2 boards x 6 finished highlights (two on 'Tester 0': a stack), plus calibration counts.
  // Hockey tab: one synthetic slate, one finished game.
  [`users/U1/researchBoards/hockey`]: { schemaVersion: 1, updatedAt: '2026-12-10T10:00:00Z', model: 'hockey-poisson-v0', leagues: ['NHL', 'Liiga', 'DEL'],
    summary: [{ group: 'All', n: 1, llModel: 1.05, llBase: 1.06, brModel: 0.6, brBase: 0.61, draws: 0, over55: 1, predOver55: 0.5, nBook: 1, llModelB: 1.05, llBook: 1.04 }],
    days: [{ day: DAY, games: [
      { league: 'Liiga', start: `${DAY}T16:30:00Z`, home: 'Team A', away: 'Team B', p1: 0.5, px: 0.21, p2: 0.29, xg: 5.3, o45: 0.6, o55: 0.44, o65: 0.28, state: 'settled', rh: 4, ra: 2, outcome: 'home', book: { p1: 2.1, px: 4.1, p2: 3.2, o45: 1.4, u45: 2.8, o55: 1.9, u55: 1.85, o65: 2.9, u65: 1.4 },
        tr: { p1: [2.1, 2.1, 2.05, 2.0, 2.0, 1.98, 1.95], px: [4.1, 4.1, 4.1, 4.1, 4.1, 4.1, 4.1], p2: [3.2, 3.2, 3.3, 3.4, 3.4, 3.5, 3.6] },
        lines: [{ mk: '1X2', sel: '1', p: 0.5, o: 2.1, v: 0.05, hl: 1, res: 'win', c: 1.95 }, { mk: '1X2', sel: 'X', p: 0.21, o: 4.1, v: -0.139, res: 'loss' }, { mk: '1X2', sel: '2', p: 0.29, o: 3.2, v: -0.072, res: 'loss' },
          { mk: 'TOT', sel: 'O', ln: 5.5, p: 0.44, o: 1.9, v: -0.164, res: 'win' }, { mk: 'TOT', sel: 'U', ln: 5.5, p: 0.56, o: 1.85, v: 0.036, hl: 1, res: 'loss', c: 1.9 }] },
      { league: 'NHL', start: `${DAY}T23:30:00Z`, home: 'AAA', away: 'BBB', hn: 'Alpha Aces', an: 'Beta Bears', p1: 0.4, px: 0.23, p2: 0.37, xg: 6.1, o45: 0.7, o55: 0.55, o65: 0.38, state: 'pending', bookLate: 1, book: { p1: 2.5, px: 4.2, p2: 2.6 },
        lines: [{ mk: '1X2', sel: '1', p: 0.4 }, { mk: '1X2', sel: 'X', p: 0.23 }, { mk: '1X2', sel: '2', p: 0.37 }] }] }, { day: '2026-12-02', games: [
      { league: 'DEL', start: '2026-12-02T17:30:00Z', home: 'Pick Home', away: 'Pick Away', p1: 0.45, px: 0.22, p2: 0.33, xg: 5.6, o45: 0.65, o55: 0.47, o65: 0.31, state: 'pending',
        book: { p1: 2.15, px: 4.2, p2: 3.1, o45: 1.45, u45: 2.6, o55: 2.05, u55: 1.75, o65: 3.0, u65: 1.36 },
        lines: [{ mk: '1X2', sel: '1', p: 0.45, o: 2.15, v: -0.032 }, { mk: '1X2', sel: 'X', p: 0.22, o: 4.2, v: -0.076 }, { mk: '1X2', sel: '2', p: 0.33, o: 3.1, v: 0.023 },
          { mk: 'TOT', sel: 'O', ln: 5.5, p: 0.47, o: 2.05, v: -0.037 }, { mk: 'TOT', sel: 'U', ln: 5.5, p: 0.53, o: 1.75, v: -0.073 }] } ] }],
    hlRule: { version: 'hk-hl-v1', minValue: 0.03 },
    // Logos: one that loads, one broken link that must fall back to the initials.
    logos: { 'Liiga|Team A': 'https://media.api-sports.io/hockey/teams/1.png', 'NHL|AAA': 'https://broken.test/aaa.svg' },
    history: [{ d: DAY, lg: 'Liiga', t: `${DAY}T16:30:00Z`, h: 'Team A', a: 'Team B', mk: '1X2', sel: '1', p: 0.5, o: 2.1, v: 0.05, res: 'win', pf: 1.1, c: 2.0, cq: 0.48, sc: [4, 2] },
      { d: DAY, lg: 'Liiga', t: `${DAY}T16:30:00Z`, h: 'Team A', a: 'Team B', mk: 'TOT', sel: 'U', ln: 5.5, p: 0.56, o: 1.85, v: 0.036, res: 'loss', pf: -1 },
      { d: '2026-12-01', lg: 'NHL', t: '2026-12-01T00:30:00Z', h: 'AAA', a: 'BBB', mk: '1X2', sel: '2', p: 0.4, o: 2.8, v: 0.12, res: 'loss', pf: -1, sc: [3, 3], fx: [4, 3, 'OT'] }],
    bench: [[DAY, 'Liiga', 0, 2.1, 1, 0, 2.1, 1, 1.85, 0, 'U5.5', 0.036, 2.1, 1, '1', 0.01, 1.85, 0, 'U5.5', 0.036], [DAY, 'NHL', 2, 1.8, 0, 0, 2.3, 1, 2.3, 1, '1', 0.04, 2.3, 1, '1', 0.04, 1.9, 1, 'O5.5', -0.02], ['2026-12-01', 'NHL', 0, 1.9, 1, 2, 2.0, 0]],
    calib: { all: Array.from({ length: 10 }, (_, i) => (i === 4 ? [3, 1.4, 2] : [0, 0, 0])), hl: Array.from({ length: 10 }, (_, i) => (i === 5 ? [2, 1.06, 1] : [0, 0, 0])) } },
  [`users/U1/researchBoards/results`]: { schemaVersion: 1, updatedAt: '2026-12-10T08:00:00Z', months: ['2026-12'],
    days: ['2026-12-07', '2026-12-08', '2026-12-09'].map(d => ({ d, calib: Array.from({ length: 10 }, (_, i) => (i >= 4 && i <= 6 ? [20, 20 * (i / 10 + 0.05), 10 + i] : [0, 0, 0])) })) },
  [`users/U1/researchBoards/results-2026-12`]: { schemaVersion: 1, month: '2026-12', rows: ['2026-12-07', '2026-12-08', '2026-12-09'].flatMap((d, di) =>
    ['c', 'm'].flatMap(b => Array.from({ length: 6 }, (_, i) => {
      const res = i === 5 ? 'void' : (i + di) % 2 ? 'win' : 'loss';
      return { d, b, t: `${d}T23:00:00Z`, p: i < 2 ? 'Tester 0' : `Tester ${i}`, tm: 'CHI', op: 'ORL', m: ['PTS', 'REB', 'AST', 'PRA', 'PA', 'RA'][i], l: 10.5, s: i % 3 ? 'under' : 'over',
        pr: 1.9, pp: 0.56, v: [0.04, 0.07, 0.12, 0.05, 0.09, 0.03][i], f: 9.5, a: res === 'void' ? null : 8, res,
        pf: res === 'win' ? 0.9 : res === 'loss' ? -1 : 0, clv: b === 'm' ? -0.1 : null,
        mn: res === 'void' ? 0 : [37, 24, 30, 18, 33][i], um: i === 4 ? null : [26, 25, 29, 24][i] };
    }))) } };

const fakeModules = signedIn => ({
  'firebase-app.js': 'export const initializeApp=()=>({});',
  'firebase-auth.js': `export const getAuth=()=>({currentUser:null});export class GoogleAuthProvider{};
    export const signInWithPopup=async()=>{};export const signInWithRedirect=async()=>{};export const getRedirectResult=async()=>null;
    export const signOut=async()=>{};export const onAuthStateChanged=(a,cb)=>{setTimeout(()=>{a.currentUser=${signedIn ? "{uid:'U1'}" : 'null'};cb(a.currentUser)},20)};`,
  'firebase-firestore.js': `const D=${JSON.stringify(data)};export const getFirestore=()=>({});export const doc=(db,...p)=>p.join('/');
    export const getDocFromServer=async p=>({exists:()=>!!D[p],data:()=>D[p]});`
});
const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="#888"/></svg>';
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', svg: 'image/svg+xml', webmanifest: 'application/manifest+json' };

async function openApp(browser, { viewport, signedIn = true }) {
  const page = await browser.newPage({ viewport });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
  const modules = fakeModules(signedIn);
  await page.route('**/*', route => {
    const url = route.request().url();
    if (url.includes('gstatic.com/firebasejs')) return route.fulfill({ contentType: 'text/javascript', body: modules[url.split('/').pop()] });
    if (url.includes('site.api.espn.com') && url.includes('/summary?event=E0')) {
      // Live box score for the CHI @ ORL game (owner, 21 Dec: live stats on highlights).
      const labels = ['MIN', 'FG', '3PT', 'FT', 'OREB', 'DREB', 'REB', 'AST', 'STL', 'BLK', 'TO', 'PF', '+/-', 'PTS'];
      const row = (name, min, three, reb, ast, pts) => ({ athlete: { displayName: name }, stats: [min, '5-9', three, '0-0', '1', String(reb - 1), String(reb), String(ast), '0', '0', '1', '2', '+3', String(pts)] });
      const players = [{ team: { abbreviation: 'CHI' }, statistics: [{ labels, athletes: [row('Alpha Tester', '18', '2-5', 5, 3, 12)] }] },
        { team: { abbreviation: 'ORL' }, statistics: [{ labels, athletes: [row('Beta Tester', '20', '0-1', 7, 1, 9)] }] }];
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ boxscore: { players } }), headers: { 'access-control-allow-origin': '*' } });
    }
    if (url.includes('site.api.espn.com')) {
      // The board's games, plus one game an hour from now for the NBA Games tab (it shows only today's games).
      const events = fixture.scoreboard.events.map((e, i) => ({ id: `E${i}`, ...e }));
      events.push({ id: 'ETAB', date: new Date(Date.now() + 3600000).toISOString(), status: { type: { state: 'pre', shortDetail: '' } },
        competitions: [{ competitors: [{ homeAway: 'away', score: '0', team: { abbreviation: 'TST', displayName: 'Games Tab Testers' } },
          { homeAway: 'home', score: '0', team: { abbreviation: 'QQQ', displayName: 'Home Testers' } }] }] });
      // A finished game today (marked Final just now) for the winner styling.
      events.push({ id: 'EFIN', date: new Date(Date.now() - 60000).toISOString(), status: { type: { state: 'post', shortDetail: 'Final' } },
        competitions: [{ competitors: [{ homeAway: 'away', score: '101', team: { abbreviation: 'WIN', displayName: 'Winning Testers' } },
          { homeAway: 'home', score: '99', team: { abbreviation: 'LOS', displayName: 'Losing Testers' } }] }] });
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ events }), headers: { 'access-control-allow-origin': '*' } });
    }
    if (url.includes('a.espncdn.com') || url.includes('media.api-sports.io')) return route.fulfill({ contentType: 'image/svg+xml', body: LOGO });
    if (url.startsWith('http://app.test/')) {
      const path = url.slice('http://app.test/'.length).split('?')[0] || 'index.html';
      const file = join(root, path);
      if (!existsSync(file)) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ contentType: TYPES[path.split('.').pop()] || 'application/octet-stream', body: readFileSync(file) });
    }
    return route.abort();
  });
  await page.goto('http://app.test/index.html');
  return { page, errors };
}

test('app shell: signed in, Board and NBA Games work on phone and desktop without errors', { skip, timeout: 60000 }, async () => {
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  try {
    for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 900 }]) {
      const { page, errors } = await openApp(browser, { viewport });
      await page.waitForSelector('.game-head', { timeout: 10000, state: 'attached' });
      assert.equal(await page.isVisible('#login'), false, 'login hidden when signed in');
      assert.deepEqual(await page.locator('.tabs [role=tab]').allInnerTexts(), ['🏠 Today', '🏀 NBA', '🏒 Hockey']);
      // The three buttons share the bar's width equally (owner, 21 Dec: centred on phones).
      const bars = await page.evaluate(() => { const nav = document.querySelector('.tabs').getBoundingClientRect(); return [...document.querySelectorAll('.tabs [role=tab]')].map(b => { const r = b.getBoundingClientRect(); return [r.left - nav.left, nav.right - r.right]; }); });
      if (viewport.width < 600) assert.ok(Math.abs(bars[0][0] - bars[2][1]) < 12, `bar centred: ${JSON.stringify(bars)}`);
      if (viewport.width < 600) await page.locator('.tabs').screenshot({ path: '/tmp/tabs.png' });
      // By sport (owner, 21 Dec): the app opens on Today; NBA and Hockey have their own pages.
      assert.equal(await page.isVisible('#todayTab'), true);
      assert.equal(await page.isVisible('#boardTab'), false);
      assert.match(await page.innerText('#boardStatus'), /Betano prices from/);
      // Today overview (owner, 20 Dec): NBA and hockey blocks on the first screen. The fixture day
      // is in the past, so both say nothing for today yet.
      await page.waitForSelector('#todayOverview:not([hidden]) .today-ov-b', { timeout: 10000 });
      const ov = await page.innerText('#todayOverview');
      assert.match(ov, /🏀 NBA[\s\S]*no board yet[\s\S]*🏒 Hockey[\s\S]*no games frozen yet/);
      // Notifications button: it always explains what happened (the test browser has no push service).
      const bellBtn = page.locator('#todayOverview .today-ov-bell');
      if (await bellBtn.count()) {
        await bellBtn.click();
        await page.waitForSelector('#todayOverview .today-ov-msg');
        assert.match(await page.innerText('#todayOverview .today-ov-msg'), /Could not turn on notifications|Notifications are/, 'the button always explains what happened');
      }
      if (viewport.width < 600) await page.locator('#todayOverview').screenshot({ path: '/tmp/today.png' });
      // Live now (owner, 21 Dec): the live CHI @ ORL game has 3 highlights: 1 already won, 2 on track.
      await page.waitForSelector('#todayLive:not([hidden]) .today-live-row', { timeout: 10000 });
      assert.match(await page.innerText('#todayLive'), /LIVE NOW[\s\S]*🏀 3 live highlights[\s\S]*1 already won · 2 on track/);
      // Track record (owner, 21 Dec): both sports, last 7 days and this month.
      assert.match(await page.innerText('#todayRecord'), /TRACK RECORD[\s\S]*Last 7 days[\s\S]*This month[\s\S]*🏀 NBA[\s\S]*🏒 Hockey/);
      // System health: the test data is old, so both parts are flagged, and the box opens by itself.
      assert.match(await page.innerText('#todayHealth summary'), /⚠️ System: 2 things to check/);
      assert.match(await page.innerText('#todayHealth'), /🏒 Hockey updated[\s\S]*No hockey update for over 10 hours/);
      if (viewport.width < 600) await page.screenshot({ path: '/tmp/today-full.png', fullPage: true });
      await page.click('#tab-nba');
      assert.equal(await page.isVisible('#boardTab'), true, 'NBA opens on its Board');
      // Board notes folded into one button with counts (owner, 21 Dec).
      assert.equal(await page.innerText('#boardNotes summary'), 'ⓘ Players left out and how the board works · 2 uncertain · 1 role change');
      assert.equal(await page.isVisible('#boardNotes .board-note'), false, 'closed until tapped');
      await page.click('#boardNotes summary');
      assert.match(await page.innerText('#boardNotes'), /Uncertain status, not highlighted: Unsure One \(day-to-day\), Unsure Two/);
      if (viewport.width < 600) await page.locator('#boardNotes').screenshot({ path: '/tmp/notes.png' });
      // Phones open in Mobile view by default; wider screens keep the 800 px Wide view.
      assert.match(await page.getAttribute('meta[name=viewport]', 'content'), viewport.width < 600 ? /width=device-width/ : /width=800/);

      // Highlights: grouped by game in tip-off order, statuses from the scoreboard.
      const heads = await page.locator('.game-head').allInnerTexts();
      assert.equal(heads.length, 2);
      assert.match(heads[0], /CHI\s*@\s*ORL/);
      assert.match(heads[0], /LIVE · Q2 5:01/);
      assert.match(heads[1], /LAL\s*@\s*SAC/);
      assert.equal(await page.locator('.pline').count(), 4, 'only highlighted rows become lines');
      assert.equal(await page.locator('.pcard').count(), 3, 'one card per player');
      assert.match(await page.locator('.pline').first().innerText(), /Under 18\.5 PTS[\s\S]*1\.95/);
      assert.equal(await page.locator('.stack-badge').count(), 1, 'win-or-lose-together badge on the player with two highlights');
      assert.equal(await page.locator('.pcard').first().locator('.pline').count(), 2, 'both of his lines sit in one card');

      // Line details: chance for our side, the break-even mark and the price move since the morning.
      const first = await page.locator('.pline').first().innerText();
      assert.match(first, /Chance of Under\s*59%[\s\S]*model 69% · Betano 49%/);
      assert.match(first, /break-even at this price \(51%\)/);
      assert.match(first, /2\.02 → 1\.95 ▼ market moved our way/);
      assert.equal(await page.locator('.pline').first().locator('.cbar .ceven').count(), 1);
      // Live stats (owner, 21 Dec): Alpha 12 PTS against Under 18.5 and 20 PRA against Under 30.5; Beta 7 REB over 6.5.
      await page.waitForSelector('.pl-live', { timeout: 10000 });
      const lives = (await page.locator('.pl-live').allInnerTexts()).map((x) => x.replace(/\s+/g, ' ').trim());
      assert.ok(lives.includes('🔴 Live 12 PTS · 6.5 to spare · 18 min'), lives.join(' | '));
      assert.ok(lives.includes('🔴 Live 20 PRA · 10.5 to spare · 18 min'), lives.join(' | '));
      assert.ok(lives.includes('🔴 Live 7 REB · ✓ over the line · 20 min'), lives.join(' | '));
      assert.equal(await page.locator('.pl-live.good').count(), 3);
      if (viewport.width < 600) await page.locator('.pcard').first().screenshot({ path: '/tmp/live.png' });

      // Tonight summary.
      assert.match(await page.innerText('.tonight'), /2\s+games[\s\S]*4\s+highlights/);

      // Filters.
      await page.click('.mchip:text-is("PRA")');
      assert.match(await page.innerText('.hl-count'), /^1 of 4 highlights/);
      await page.click('.mchip:text-is("All")');
      await page.check('text=Hide started games');
      assert.match(await page.innerText('.hl-count'), /^1 of 4 highlights/, 'the live game is hidden');
      await page.uncheck('text=Hide started games');
      // Research-only board (NBA-40 review, 24 Dec): a note instead of highlights, no filter buttons.
      await page.selectOption('#boardDay', '2026-12-09');
      await page.waitForSelector('.research-note');
      assert.equal(await page.innerText('#hlHead'), 'Research only');
      assert.equal(await page.locator('#hlControls .mchip').count(), 0);
      assert.match(await page.innerText('.tonight'), /highlights · research only/);
      assert.ok(await page.locator('#boardRows tr').count() > 1, 'every line is still listed');
      if (viewport.width < 600) await page.locator('#boardHighlights').screenshot({ path: '/tmp/research.png' });
      await page.selectOption('#boardDay', '');
      await page.waitForSelector('.mchip.v10');
      // Value +10% button (owner, 24 Dec): only the PTS highlight has value 12%.
      await page.click('.mchip.v10');
      assert.match(await page.innerText('.hl-count'), /^1 of 4 highlights \(filtered\)/);
      assert.equal(await page.locator('.mchip.v10').getAttribute('aria-pressed'), 'true');
      if (viewport.width < 600) await page.locator('#hlControls').screenshot({ path: '/tmp/v10.png' });
      await page.click('.mchip.v10');
      assert.match(await page.innerText('.hl-count'), /^4 of 4 highlights$/);

      // No horizontal scrolling of the page itself.
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'page fits the screen width');
      // Tapping the NBA block on Today opens NBA → Board; long notes are folded behind "ⓘ".
      await page.click('#tab-today');
      await page.click('#todayOverview .today-ov-b >> nth=0');
      assert.equal(await page.isVisible('#boardTab'), true);
      assert.deepEqual(await page.locator('#subNba .seg-b').allInnerTexts(), ['🎯 Board', '🏀 Games', '📈 Results']);
      assert.ok(await page.locator('#boardTab details.info').count() >= 2, 'explanations folded');
      assert.equal(await page.isVisible('#boardTab .hl-legend'), false, 'legend closed until tapped');
      await page.click('#boardTab .board-head details.info summary');
      assert.equal(await page.isVisible('#boardIntro'), true, 'opens on tap');
      if (viewport.width < 600) await page.screenshot({ path: '/tmp/nav-nba.png' });

      // Results tab: tiles, the three charts, breakdowns and the paged list.
      await page.click('#subNba .seg-b[data-sub="results"]');
      assert.equal(await page.evaluate(() => location.hash), '#nba/results');
      await page.waitForFunction(() => /finished highlights across 3 slate day/.test(document.getElementById('resStatus')?.innerText || ''), null, { timeout: 10000 });
      assert.match(await page.innerText('#resTiles'), /18\s+finished highlights/);
      assert.equal(await page.locator('#resProfit svg path.line-c').count(), 1);
      assert.equal(await page.locator('#resProfit svg path.band').count(), 1);
      assert.ok(await page.locator('#resClv svg circle').count() >= 3);
      assert.ok(await page.locator('#resCalib svg circle').count() >= 3);
      assert.match(await page.locator('#resProfit + .hkr-legend').innerText(), /Closing board highlights[\s\S]*Early board highlights[\s\S]*Range of luck/);
      if (viewport.width > 600) { await page.locator('#resProfit').scrollIntoViewIfNeeded(); await page.screenshot({ path: '/tmp/nba-legend.png', fullPage: true }); }
      assert.match(await page.innerText('#resBreak'), /MARKET[\s\S]*SIDE[\s\S]*VALUE[\s\S]*MINUTES WARNING/);
      assert.match(await page.innerText('#resBreak'), /MARKET\s+ROI/, 'breakdown says its numbers are ROI');
      assert.ok(await page.locator('#resBreak .rb-row .rb-mid').count() >= 3, 'breakdown bars grow from a centre line');

      // Hockey tab (design 19 Dec): one list of game cards, highlights marked in place.
      await page.click('#tab-hockey');
      // League groups (20 Dec): closed buttons, ordered by first face-off; the Liiga one has a highlight.
      await page.waitForSelector('.hk-lg-btn', { timeout: 10000 });
      assert.equal(await page.locator('.hk2-card').count(), 0, 'leagues start closed');
      assert.deepEqual(await page.locator('.hk-lg-name').allInnerTexts(), ['Liiga', 'NHL']);
      assert.equal(await page.locator('.hk-lg-name .lg-flag svg').count(), 2, 'each league button has a drawn flag');
      if (viewport.width > 600) await page.locator('.hk-lg-name').first().locator('xpath=../..').screenshot({ path: '/tmp/flags.png' });
      assert.match(await page.locator('.hk-lg-btn').first().innerText(), /1 game[\s\S]*★ 2/);
      await page.click('.hk-lg-btn[data-league="Liiga"]');
      assert.equal(await page.locator('.hk2-card').count(), 1, 'one league open');
      await page.click('.hk-lg-btn[data-league="NHL"]');
      assert.equal(await page.locator('.hk2-card').count(), 2);
      assert.match(await page.innerText('#hkSummary'), /2\s+games[\s\S]*2\s+highlights[\s\S]*1 \/ 1\s+won \/ lost/);
      const hkFirst = page.locator('.hk2-card').first();
      assert.match(await hkFirst.locator('.hk2-band').innerText(), /★ HIGHLIGHT · 1 Team A @ 2\.10 · \+5% · Under 5\.5 @ 1\.85 · \+4%[\s\S]*also PICK 1 \+ 2/);
      assert.equal(await hkFirst.locator('.hk2-band').count(), 1, 'one band (design C4, 24 Dec)');
      assert.equal(await hkFirst.locator('tr.hlr').count(), 2, 'both highlighted bets get the green row');
      assert.equal(await hkFirst.locator('tr.hlr .t.p1').count(), 1, 'the best of the two is PICK 1 (owner, 27 Dec)');
      assert.equal(await hkFirst.locator('tr.hlr .t.p2').count(), 1, 'the other pick is PICK 2');
      assert.match(await hkFirst.locator('tr.hlr').first().innerText(), /1 Team A[\s\S]*PICK 1/);
      if (viewport.width < 600) await hkFirst.screenshot({ path: '/tmp/hlcard.png' });
      for (const tb of await page.locator('.hk3-table').all()) assert.ok(await tb.evaluate((e) => e.scrollWidth <= e.parentElement.clientWidth + 1), 'card table fits the screen');
      assert.match(await hkFirst.locator('.hk3-head').innerText(), /Team A[\s\S]*4\s*–\s*2[\s\S]*after 60 min · 6 goals[\s\S]*Team B/i);
      assert.deepEqual(await hkFirst.locator('.hk3-barrow.model .hk3seg').allInnerTexts(), ['50%', '21%', '29%'], 'model chances in the bar');
      assert.equal(await hkFirst.locator('.hk3-barrow.book .hk3seg').count(), 3, 'Betano without margin under it');
      assert.match(await hkFirst.locator('.hk3-table').innerText(), /WINNER · 60 MIN[\s\S]*1 Team A[\s\S]*50%[\s\S]*2\.10[\s\S]*close 1\.95[\s\S]*\+5%[\s\S]*WON[\s\S]*\+1\.10u/);
      assert.match(await hkFirst.locator('.hk3-table').innerText(), /TOTAL GOALS[\s\S]*6 scored[\s\S]*Over 4\.5[\s\S]*1\.40[\s\S]*−16%[\s\S]*Under 5\.5[\s\S]*1\.85[\s\S]*close 1\.90[\s\S]*\+4%[\s\S]*LOST[\s\S]*Over 6\.5[\s\S]*2\.90/i);
      // Betano's total-goal prices inside the bars (owner, 20 Dec): Over, or Under where the Under is the highlight.
      assert.match(await hkFirst.locator('.hk3-foot').innerText(), /Pick 1\s*\+1\.10u[\s\S]*Both\s*\+0\.10u/);
      // Closing price and price line (owner, 20 Dec): home shortened 2.10 → 1.95.
      assert.equal(await hkFirst.locator('td.px small.in').first().innerText(), 'close 1.95');



      assert.equal(await hkFirst.locator('.hk2-foot').count(), 0);
      assert.equal(await page.locator('.hk2-late').count(), 1, 'late-matched prices marked as information only');
      // Model's pick (owner, 21 Dec), purple ◆, apart from the green ★: on the highlighted card the pick is the
      // highlighted 1; on the DEL card without a highlight the pick is 2 @ 3.10 (+2.3%), with its own band.
      assert.equal(await hkFirst.locator('tr.hlr .tag.won').count(), 1);
      await page.selectOption('#hkDay', '2026-12-02');
      await page.click('.hk-lg-btn[data-league="DEL"]');
      const pickCard = page.locator('.hk2-card.pk');
      assert.match(await pickCard.locator('.hk3-table').innerText(), /2 Pick Away\s*PICK 1[\s\S]*3\.10[\s\S]*\+2%[\s\S]*Over 5\.5\s*PICK 2[\s\S]*2\.05[\s\S]*−4%/);
      assert.equal(await pickCard.locator('tr.pkr').count(), 2, 'both picks marked purple');
      assert.equal(await pickCard.locator('tr.pkr.best').count(), 1, 'PICK 1 brighter');
      // Started more than 4 hours ago with no result (owner, 27 Dec): not shown as LIVE.
      assert.match(await pickCard.locator('.hk3-head').innerText(), /result not in yet/i);
      assert.equal(await pickCard.locator('.hk3-time.live').count(), 0);
      assert.equal(await pickCard.locator('.hk2-band').count(), 0, 'no green highlight band');
      if (viewport.width < 600) await pickCard.screenshot({ path: '/tmp/pick.png' });
      await page.selectOption('#hkDay', '');
      // NHL full names under the abbreviation (owner, 20 Dec).
      assert.deepEqual(await page.locator('.hk2-tn small').allInnerTexts(), ['Alpha Aces', 'Beta Bears']);
      if (viewport.width < 600) await page.locator('.hk2-card', { hasText: 'Alpha Aces' }).screenshot({ path: '/tmp/nhl-names.png' });
      // Draws per day (owner, 20 Dec): the settled game ended 4–2, so no draw; model expected 0.21.
      assert.match(await page.innerText('#hkSummary'), /0 draws after 60 min in 1 finished game \(0%\) · model expected 0\.2/);
      assert.equal(await hkFirst.locator('td.res .yes').count() + await hkFirst.locator('td.res .no').count() + await hkFirst.locator('td.res .tag').count(), 6, 'every line shows its result');
      assert.match(await hkFirst.locator('.hk3-table').innerText(), /Over 4\.5[\s\S]*60%[\s\S]*✓/);
      assert.equal(await page.locator('.hk2-card.hl').count(), 1);
      // Team logos: Team A has one; AAA's link is broken, so its badge falls back to the initials.
      await page.waitForFunction(() => [...document.querySelectorAll('.hk2-crest img')].every(i => i.complete), null, { timeout: 5000 });
      await page.waitForTimeout(200);
      assert.equal(await hkFirst.locator('.hk2-crest.has-logo img').count(), 1, 'Team A shows its logo');
      const nhlCard = page.locator('.hk2-card').nth(1);
      assert.equal(await nhlCard.locator('.hk2-crest img').count(), 0, 'broken logo removed');
      assert.match(await nhlCard.locator('.hk2-crest').first().innerText(), /^[A-Z]{1,3}$/, 'initials instead');
      assert.equal(await page.locator('.hk-under').count(), 0, 'no underdog badge when the model agrees with Betano');
      await page.click('#hkOnlyHl');
      assert.equal(await page.locator('.hk2-card').count(), 1, 'Highlights only');
      assert.equal(await page.locator('.hk-lg').count(), 1, 'Highlights only hides leagues without one');
      await page.click('#hkOnlyHl');
      await page.click('.hk-lg-btn[data-league="NHL"]');
      assert.equal(await page.locator('.hk2-card').count(), 1, 'closing a league hides its games');
      assert.equal(await page.locator('.hk-lg-btn[data-league="NHL"]').getAttribute('aria-expanded'), 'false');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'hockey tab fits the screen width');
      // Hockey → Results shows only the hockey record.
      await page.click('#subHockey .seg-b[data-sub="results"]');
      assert.equal(await page.isVisible('#resHockey'), true);
      assert.equal(await page.isVisible('#resNba'), false);
      assert.match(await page.innerText('#hkTracking'), /1\.050 \/ 1\.040 \(1\)/);
      // Value at Betano's closing price (NBA-65): 2.10 × 0.48 − 1 = +1%, 12:00 price better than the close.
      assert.match(await page.innerText('#hkrClv'), /All\s+1\s+\+1%[\s\S]*1 \/ 0 \/ 0/);
      assert.match(await page.innerText('#hkTracking'), /All\s+1\s+1\.050 \/ 1\.060/);
      assert.match(await page.innerText('#hkrTiles'), /3\s+finished highlights[\s\S]*1 \/ 2\s+won \/ lost/);
      // Day dropdown (owner, 20 Dec): All time, then each day newest first with its ✅/❌ count.
      const hkDays = await page.locator('#hkrPeriod option').allInnerTexts();
      assert.equal(hkDays[0], 'All time');
      assert.match(hkDays[1], /1✅ 1❌/);
      assert.match(hkDays[2], /Tue 01 Dec · 0✅ 1❌/);
      // Chart + ranking (owner, 24 Dec, design A): rows ranked by profit; Betano's fav +1.10 −1 +0.90, model's fav +1.10 +1.30 −1.
      const cmp = await page.innerText('#hkrCompare');
      assert.match(cmp, /Betano's favourite\s+3 bets · 2 won \(67%\)\s+\+1\.00u/);
      assert.match(cmp, /Model's favourite\s+3 bets · 2 won \(67%\)\s+\+1\.40u/);
      // Two model picks per game (owner, 23 Dec): 1X2 +1.10 +1.30; totals −1 +0.90; both 4 bets 3 won +2.30.
      assert.match(cmp, /1X2 pick\s+2 bets · 2 won \(100%\)\s+\+2\.40u/);
      assert.match(cmp, /Total-goals pick\s+2 bets · 1 won \(50%\)\s+−0\.10u/);
      assert.match(cmp, /Best of the two\s+2 bets · 1 won \(50%\)\s+\+0\.30u/);
      assert.match(cmp, /Both picks\s+4 bets · 3 won \(75%\)\s+\+2\.30u/);
      const ranks = await page.locator('#hkrCompare .hkr-rk .nm b').allInnerTexts();
      assert.equal(ranks[0], '1X2 pick', 'best first');
      assert.equal(ranks.length, 7, 'every strategy ranked');
      // Highlights and Best of the two selected by default: 2 lines in colour, the other 5 grey.
      assert.equal(await page.locator('#hkrCompare .hkr-rk.on').count(), 2);
      assert.equal(await page.locator('#hkrProfit svg .line-sel').count(), 2);
      assert.equal(await page.locator('#hkrProfit svg .line-dim').count(), 5);
      await page.locator('#hkrCompare .hkr-rk', { hasText: 'Both picks' }).click();
      assert.equal(await page.locator('#hkrProfit svg .line-sel').count(), 3, 'tapping a row brings its line forward');
      assert.equal(await page.locator('#hkrCompare .hkr-rk', { hasText: 'Both picks' }).getAttribute('aria-pressed'), 'true');
      await page.locator('#hkrCompare .hkr-rk', { hasText: 'Both picks' }).click();
      assert.equal(await page.locator('#hkrProfit svg .line-sel').count(), 2, 'tapping again sends it back');
      const rk = await page.locator('#hkrCompare .hkr-rank').evaluate(e => [e.scrollWidth, e.clientWidth]);
      assert.ok(rk[0] <= rk[1] + 1, 'ranking fits the screen');
      if (viewport.width > 600) await page.locator('#resHockey').screenshot({ path: '/tmp/hkprofit.png' });
      else await page.locator('#resHockey').screenshot({ path: '/tmp/hkprofit-phone.png' });
      await page.selectOption('#hkrPeriod', DAY);
      assert.match(await page.innerText('#hkrStatus'), /only · 2 finished highlight/);
      assert.match(await page.innerText('#hkrCompare'), /Betano's favourite\s+2 bets · 1 won \(50%\)\s+\+0\.10u/, 'one day only');
      assert.match(await page.innerText('#resHockey'), /Calibration: did the chances come true\? · all days/);
      assert.match(await page.innerText('#hkrTiles'), /2\s+finished highlights[\s\S]*1 \/ 1\s+won \/ lost[\s\S]*\+0\.10u/);
      assert.equal(await page.locator('#hkrProfit svg .line-sel').count(), 2, 'profit lines');
      assert.equal(await page.locator('#hkrCalib svg .cal-hl').count(), 1, 'calibration dots');
      assert.match(await page.innerText('#hkrBreak'), /LEAGUE[\s\S]*Liiga[\s\S]*MARKET[\s\S]*Home[\s\S]*Under[\s\S]*VALUE/);
      assert.equal(await page.locator('#hkrList .res-item').count(), 2);
      await page.selectOption('#hkrResult', 'win');
      assert.equal(await page.locator('#hkrList .res-item').count(), 1);
      assert.match(await page.innerText('#hkrList'), /1 · Team A win @ 2\.10[\s\S]*\+1\.10u\s*4–2/, 'the 60-minute score replaces Won');
      assert.match(await page.locator('#hkrGames').innerHTML(), /Team A – Team B[\s\S]*4–2/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'hockey results fit the screen width');
      if (viewport.width < 600) await page.screenshot({ path: '/tmp/nav-hockey-results.png' });
      await page.click('#tab-nba');
      assert.equal(await page.isVisible('#resNba'), true, 'NBA remembers its last page (Results)');
      assert.equal(await page.isVisible('#resHockey'), false);
      assert.ok(await page.locator('#resBreak .rb-row.small').count() >= 1, 'small samples are faded');
      assert.match(await page.innerText('#resStack'), /All highlights[\s\S]*Max 2 per player[\s\S]*Max 1 per player[\s\S]*Players with 2 or more/);
      assert.match(await page.innerText('#resStack'), /3 stacks of 2\+ settled highlights: 0 all won, 0 all lost, 3 split/);
      if (viewport.width > 600) await page.locator('#resStack').screenshot({ path: '/tmp/stack.png' });
      assert.equal(await page.locator('#resList .res-item').count(), 18);
      assert.match(await page.locator('#resList .res-item').first().innerText(), /(Over|Under) 10\.5 [A-Z]+[\s\S]*Tester/);
      assert.match(await page.innerText('#resTiles'), /profit, 1u each/);
      // NBA-43: minutes played vs usual minutes; a change of 5+ is marked; voids show none.
      assert.equal(await page.locator('.res-item .ri-min').count(), 15);
      assert.equal(await page.locator('.res-item .ri-min.big').count(), 6);
      assert.match(await page.locator('.res-item .ri-min').allInnerTexts().then(t => t.join('|')), /37 min · usual 26 \(\+11\)/);
      assert.equal(await page.locator('#resTiles .rtile svg.spark').count(), 4, 'a trend line in each tile (3 nights)');
      await page.selectOption('#resResult', 'void');
      assert.equal(await page.locator('#resList .res-item').count(), 3);
      await page.selectOption('#resResult', '');
      await page.click('#resultsTab .seg-b[data-g=m]');
      assert.equal(await page.getAttribute('#resultsTab .seg-b[data-g=m]', 'aria-pressed'), 'true');
      assert.match(await page.innerText('#resTiles'), /18\s+finished highlights/);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'Results tab fits the screen width');
      // NBA-49: one night only, or all time.
      const periods = await page.locator('#resPeriod option').allInnerTexts();
      assert.equal(periods[0], 'All time');
      assert.equal(periods.length, 4);
      assert.match(periods[1], /09 Dec · \d✅ \d❌/);
      await page.selectOption('#resPeriod', '2026-12-08');
      assert.match(await page.innerText('#resTiles'), /^6\s+finished highlights/);
      assert.equal(await page.locator('#resList .res-item').count(), 6);
      assert.match(await page.innerText('#resStatus'), /08 Dec only/);
      assert.equal(await page.isVisible('#resDay'), false, 'the list\'s own day filter is hidden for one night');
      assert.ok(await page.locator('#resCalib svg circle').count() >= 1);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), 'one night fits the screen width');
      await page.selectOption('#resPeriod', '');
      assert.match(await page.innerText('#resTiles'), /18\s+finished highlights/);
      assert.equal(await page.isVisible('#resDay'), true);

      // NBA Games tab.
      await page.click('#subNba .seg-b[data-sub="games"]');
      await page.waitForFunction(() => /Games Tab Testers/.test(document.getElementById('gamesList')?.innerText || ''), null, { timeout: 10000 });
      assert.equal(await page.isVisible('#boardTab'), false);
      assert.match(await page.innerText('#gamesList'), /TST[\s\S]*Games Tab Testers/, 'abbreviation and full name');
      assert.match(await page.locator('.game-team-row.is-winner').first().innerText(), /WIN[\s\S]*101/, 'winner of a final game is marked');
      assert.equal(await page.locator('.game-team-row.is-loser').count(), 1);

      assert.deepEqual(errors, [], `no script errors at ${viewport.width}px`);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test('app shell: signed out shows only the sign-in panel', { skip, timeout: 30000 }, async () => {
  const browser = await chromium.launch({ executablePath, args: ['--no-sandbox'] });
  try {
    const { page, errors } = await openApp(browser, { viewport: { width: 390, height: 844 }, signedIn: false });
    await page.waitForTimeout(300);
    assert.equal(await page.isVisible('#login'), true);
    assert.equal(await page.isVisible('#app'), false);
    assert.equal(await page.isVisible('#signout'), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});
