import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { signedAssertion } from '../cloud/google-auth.mjs';
import { encode, decode } from '../cloud/firestore-rest.mjs';
import { dailyRun } from '../cloud/daily-run.mjs';
import { season, payload } from './fixtures/synthetic-league-game-log.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const SA = { client_email: 'runner@example.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };

test('the service-account assertion is a valid RS256 JWT for the token endpoint', () => {
  const jwt = signedAssertion(SA, { scope: 'x', nowSeconds: 1000 });
  const [h, c, sig] = jwt.split('.');
  const verify = createVerify('RSA-SHA256'); verify.update(`${h}.${c}`);
  assert.ok(verify.verify(publicKey, Buffer.from(sig, 'base64url')));
  const claims = JSON.parse(Buffer.from(c, 'base64url'));
  assert.deepEqual([claims.iss, claims.aud, claims.exp - claims.iat], [SA.client_email, 'https://oauth2.googleapis.com/token', 3600]);
  assert.throws(() => signedAssertion({}, { scope: 'x' }), /incomplete/);
});

test('Firestore values round-trip', () => {
  const value = { a: 1, b: 1.5, c: 'x', d: null, e: [true, { f: 2 }], g: Number.NaN };
  assert.deepEqual(decode(encode(value)), { ...value, g: null });
});

// SYNTHETIC: four seasons of the two-team fixture, one Betano snapshot, one ESPN day.
function dataRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'data-repo-'));
  mkdirSync(join(dir, 'raw', 'nba'), { recursive: true });
  for (const [start, id] of [['2096-10-20', '22096'], ['2097-10-20', '22097'], ['2098-10-20', '22098'], ['2099-10-20', '22099']]) {
    const lines = season({ games: 30, start }).map(r => ({ ...r, SEASON_ID: id, GAME_ID: '00' + id.slice(3) + r.GAME_ID.slice(4),
      PLAYER_NAME: r.PLAYER_ID === 1990100001 ? 'Alpha Tester' : 'Beta Tester' }));
    writeFileSync(join(dir, 'raw', 'nba', `leaguegamelog-${id}.json.gz`), gzipSync(JSON.stringify(payload(lines))));
  }
  return dir;
}

function fakeCloud({ snapshotStart = '2100-01-06T00:30:00.000Z' } = {}) {
  const writes = new Map();
  let withClosing = false;
  const calls = [];
  const odds = [{ fixtureId: 'fx', statusId: 0, startTime: snapshotStart, participant1Id: 1, participant2Id: 2,
    bookmakerOdds: { 'betano.pt': { markets: { 101: { outcomes: {
      101: { players: { 7: { playerName: 'Tester, Alpha', price: 1.8, active: true } } },
      102: { players: { 7: { playerName: 'Tester, Alpha', price: 1.95, active: true } } } } } } } } }];
  const fetchImpl = async (url, options = {}) => {
    url = String(url); calls.push([options.method ?? 'GET', url]);
    const json = body => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
    if (url.startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'SYNTHETIC-TOKEN' });
    assert.ok(url.includes('espn.com') || options.headers?.Authorization === 'Bearer SYNTHETIC-TOKEN');
    if (url.includes('/scoreboard')) return json({ events: [] });
    for (const [kind, takenAt] of [['morning', '2100-01-05T11:00:00.000Z'], ['closing', '2100-01-05T23:50:00.000Z']]) {
      if (kind === 'closing' && !withClosing) continue;
      if (url.includes(`/betanoSnapshotsRaw/2100-01-05-${kind}`)) return json({ fields: {
        takenAt: { stringValue: takenAt }, gzip: { bytesValue: gzipSync(JSON.stringify(odds)).toString('base64') } } });
      if (url.includes(`/betanoSnapshots/2100-01-05-${kind}`)) return json({ fields: { injuries: { arrayValue: { values: [] } } } });
    }
    if (url.includes('/documents/users?')) return json({ documents: [{ name: 'projects/p/databases/(default)/documents/users/OWNER' }] });
    if (options.method === 'PATCH') {
      writes.set(url.split('/documents/')[1], decode({ mapValue: { fields: JSON.parse(options.body).fields } }));
      return json({});
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { fetchImpl, writes, calls, addClosing: () => { withClosing = true; } };
}

test('a full run: store rebuilt, snapshot pulled, decisions frozen, board and tracking written; a repeat run does nothing', async () => {
  const dataDir = dataRepo();
  const workDir = mkdtempSync(join(tmpdir(), 'work-'));
  const catalogueId = Object.keys(JSON.parse(readFileSync('functions/betano-catalogue.json', 'utf8')).markets)[0];
  try {
    // Use a real catalogue market ID in the synthetic odds.
    const cloud = fakeCloud();
    const realFetch = cloud.fetchImpl;
    const fetchImpl = async (url, options) => {
      const response = await realFetch(url, options);
      if (!String(url).includes('betanoSnapshotsRaw') || !response.ok) return response;
      const body = await response.json();
      const odds = JSON.parse((await import('node:zlib')).gunzipSync(Buffer.from(body.fields.gzip.bytesValue, 'base64')));
      const m = odds[0].bookmakerOdds['betano.pt'].markets;
      const cat = JSON.parse(readFileSync('functions/betano-catalogue.json', 'utf8')).markets[catalogueId];
      const [overId, underId] = Object.entries(cat.sides).sort((a, b) => a[1].localeCompare(b[1])).map(([id]) => id);
      odds[0].bookmakerOdds['betano.pt'].markets = { [catalogueId]: { outcomes: { [overId]: m[101].outcomes[101], [underId]: m[101].outcomes[102] } } };
      body.fields.gzip.bytesValue = gzipSync(JSON.stringify(odds)).toString('base64');
      return { ok: true, status: 200, json: async () => body };
    };
    const nowMs = Date.parse('2100-01-05T12:00:00Z');
    const first = await dailyRun({ dataDir, workDir, serviceAccount: SA, nowMs, fetchImpl, log: () => {}, fitSeason: '2098-99' });
    assert.equal(first.skipped, false);
    const board = cloud.writes.get('users/OWNER/researchBoards/2100-01-05');
    assert.ok(board, 'board written under the owner');
    assert.equal(board.openLines, 1);
    assert.equal(board.rows[0].p, 'Alpha Tester');
    assert.equal(board.rows[0].res, 'pending');                    // the game isn't in the store
    assert.deepEqual(cloud.writes.get('users/OWNER/researchBoards/days').days.map(d => d.day), ['2100-01-05']);
    assert.ok(cloud.writes.has('users/OWNER/researchBoards/tracking'));
    assert.ok(existsSync(join(dataDir, 'tracking', 'decisions-2100-01-05.json')));
    assert.ok(cloud.calls.every(([method, url]) => !url.includes('oddspapi')));          // never OddsPapi
    assert.ok([...cloud.calls].filter(([m]) => m === 'PATCH').every(([, url]) => url.includes('/users/OWNER/researchBoards/')));
    const again = await dailyRun({ dataDir, workDir, serviceAccount: SA, nowMs, fetchImpl, log: () => {}, fitSeason: '2098-99' });
    assert.equal(again.skipped, true);
    // New code (an older or missing format in state.json) always gets one full pass.
    const statePath = join(dataDir, 'state.json');
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    writeFileSync(statePath, JSON.stringify({ lastSnapshot: saved.lastSnapshot, lastRunAt: saved.lastRunAt }));
    const afterCodeChange = await dailyRun({ dataDir, workDir, serviceAccount: SA, nowMs, fetchImpl, log: () => {}, fitSeason: '2098-99' });
    assert.equal(afterCodeChange.skipped, false);
    assert.equal((await dailyRun({ dataDir, workDir, serviceAccount: SA, nowMs, fetchImpl, log: () => {}, fitSeason: '2098-99' })).skipped, true);
    // The closing snapshot arrives: the day's document now shows the closing board; the morning
    // decision stays frozen, and its closing prices are kept for later runs.
    cloud.addClosing();
    const third = await dailyRun({ dataDir, workDir, serviceAccount: SA, nowMs: nowMs + 12 * 3600000, fetchImpl, log: () => {}, fitSeason: '2098-99' });
    assert.equal(third.skipped, false);
    const day = cloud.writes.get('users/OWNER/researchBoards/2100-01-05');
    assert.equal(day.snapshotTakenAt, '2100-01-05T23:50:00Z');
    assert.equal(day.morningTakenAt, '2100-01-05T11:00:00Z');
    assert.ok(existsSync(join(dataDir, 'tracking', 'closing-2100-01-05.json')));
    assert.equal(readdirSync(join(dataDir, 'tracking', 'boards')).length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true }); rmSync(workDir, { recursive: true, force: true });
  }
});

test('the daily Betano watch count is kept per slate day in the data repo (NBA-42)', async () => {
  const { recordBookmakerWatch } = await import('../cloud/daily-run.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'watch-'));
  try {
    const watch = { bookmaker: 'betano.pt', at: '2026-12-13T19:30:00.000Z', ok: true, games: 0, lines: 0, openLines: 0 };
    assert.deepEqual(recordBookmakerWatch(dir, { data: { slateDay: '2026-12-13', bookmakerWatch: watch } }), watch);
    assert.equal(recordBookmakerWatch(dir, { data: { slateDay: '2026-12-14' } }), null);
    recordBookmakerWatch(dir, { data: { slateDay: '2026-12-14', bookmakerWatch: { ...watch, openLines: 812 } } });
    const saved = JSON.parse(readFileSync(join(dir, 'tracking', 'bookmaker-watch.json'), 'utf8'));
    assert.deepEqual(Object.keys(saved), ['2026-12-13', '2026-12-14']);
    assert.equal(saved['2026-12-14'].openLines, 812);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
