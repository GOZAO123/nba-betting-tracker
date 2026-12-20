import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fcmMessage, tokenGone, notifyOnce } from '../cloud/notify.mjs';
import { nbaNotice } from '../cloud/daily-run.mjs';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const sa = { client_email: 'run@test.iam', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }), project_id: 'proj-test' };

function fakeFetch({ tokens = ['tokA', 'tokB'], gone = ['tokB'] } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body });
    const json = (o, status = 200) => ({ ok: status < 300, status, json: async () => o, text: async () => JSON.stringify(o) });
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) return json({ access_token: 'T' });
    if (/\/documents\/users\?/.test(url)) return json({ documents: [{ name: 'projects/p/databases/(default)/documents/users/U1' }] });
    if (/pushTokens\?/.test(url)) return json({ documents: tokens.map((t, i) => ({ name: `x/pushTokens/id${i}`, fields: { token: { stringValue: t } } })) });
    if (/pushTokens\/id\d$/.test(url) && opts.method === 'DELETE') return json({});
    if (url.includes('fcm.googleapis.com')) {
      const tok = JSON.parse(opts.body).message.token;
      return gone.includes(tok) ? json({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, 404) : json({ name: 'm1' });
    }
    return json({}, 404);
  };
  return { fetchImpl, calls };
}

test('message: data only, opens the app, lives 6 hours', () => {
  const m = fcmMessage('tok', { title: 'T', body: 'B', tag: 'hockey-2026-12-21' });
  assert.equal(m.message.token, 'tok');
  assert.deepEqual(m.message.data, { title: 'T', body: 'B', tag: 'hockey-2026-12-21', url: 'https://gozao123.github.io/nba-betting-tracker/' });
  assert.equal(m.message.webpush.headers.TTL, '21600');
  assert.equal(tokenGone(404, ''), true);
  assert.equal(tokenGone(400, '{"errorCode":"UNREGISTERED"}'), true);
  assert.equal(tokenGone(500, ''), false);
});

test('notifyOnce: sends to each token, removes gone ones, never twice a day', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntf-')), stateFile = join(dir, 'notify.json');
  const f = fakeFetch();
  const r = await notifyOnce({ serviceAccount: sa, kind: 'hockey', day: '2026-12-21', title: 'T', body: 'B', stateFile, fetchImpl: f.fetchImpl, log: () => {} });
  assert.deepEqual([r.sent, r.reason], [1, 'sent']);
  assert.ok(f.calls.some((c) => c.method === 'DELETE' && c.url.endsWith('pushTokens/id1')), 'rejected token deleted');
  assert.ok(f.calls.filter((c) => c.url.includes('fcm.googleapis.com/v1/projects/proj-test/messages:send')).length === 2);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { hockey: '2026-12-21' });
  const again = await notifyOnce({ serviceAccount: sa, kind: 'hockey', day: '2026-12-21', title: 'T', body: 'B', stateFile, fetchImpl: f.fetchImpl, log: () => {} });
  assert.equal(again.reason, 'already sent today');
});

test('notifyOnce: no token yet means nothing sent and nothing remembered', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ntf-')), stateFile = join(dir, 'notify.json');
  const f = fakeFetch({ tokens: [] });
  const r = await notifyOnce({ serviceAccount: sa, kind: 'nba', day: '2026-12-21', title: 'T', body: 'B', stateFile, fetchImpl: f.fetchImpl, log: () => {} });
  assert.equal(r.reason, 'notifications not turned on in the app');
  assert.equal(existsSync(stateFile), false);
  assert.equal(f.calls.some((c) => c.url.includes('fcm.googleapis.com')), false);
});

test('NBA notice: only highlights still to come, on today\'s slate (06:00 rollover)', () => {
  const now = Date.parse('2026-12-21T20:00:00Z');
  const boards = [{ day: '2026-12-21', lines: [
    { highlight: true, startTime: '2026-12-22T00:30:00Z' }, { highlight: true, startTime: '2026-12-22T03:00:00Z' },
    { highlight: false, startTime: '2026-12-22T00:30:00Z' }, { highlight: true, startTime: '2026-12-21T19:00:00Z' }] }];
  const m = nbaNotice(boards, now);
  assert.equal(m.day, '2026-12-21');
  assert.equal(m.title, '🏀 NBA board: 2 highlights');
  assert.match(m.body, /First tip-off 00:30 Lisbon/);
  assert.equal(nbaNotice([{ day: '2026-12-20', lines: [{ highlight: true, startTime: '2026-12-22T00:30:00Z' }] }], now), null);
});
