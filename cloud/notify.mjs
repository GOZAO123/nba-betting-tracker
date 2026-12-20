// Push notifications to the owner's phone (owner, 20 Dec 2026): "highlights are ready".
// The app saves its Firebase Cloud Messaging token in users/{uid}/pushTokens/{id} (narrow
// Firestore rule). The runs send one message per kind and slate day through the FCM HTTP v1
// API with the service account they already use. Free (Firebase Cloud Messaging has no cost).
// Tokens the push service rejects for good are deleted. Nothing is sent without a token.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { accessToken } from './google-auth.mjs';
import { firestore } from './firestore-rest.mjs';

const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const APP_URL = 'https://gozao123.github.io/nba-betting-tracker/';

/** The message for one token: data only, the app's service worker shows it. */
export function fcmMessage(token, { title, body, tag, url = APP_URL }) {
  return { message: { token, data: { title, body, tag, url }, webpush: { headers: { Urgency: 'high', TTL: '21600' }, fcm_options: { link: url } } } };
}

/** True when FCM says the token is gone for good (app uninstalled, permission withdrawn). */
export function tokenGone(status, bodyText) {
  return status === 404 || (status === 400 && /UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT/.test(bodyText ?? ''));
}

/**
 * Send once per kind and day. `stateFile` remembers what was sent (kept in the data repo).
 * Returns { sent, skipped, reason }.
 */
export async function notifyOnce({ serviceAccount, kind, day, title, body, stateFile, fetchImpl = fetch, log = console.log }) {
  if (!serviceAccount) return { sent: 0, skipped: true, reason: 'no service account' };
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : {};
  if (state[kind] === day) return { sent: 0, skipped: true, reason: 'already sent today' };
  const db = firestore(await accessToken(serviceAccount, { fetchImpl }), { fetchImpl });
  const uids = await db.listIds('users');
  if (uids.length !== 1) return { sent: 0, skipped: true, reason: `expected one app user, found ${uids.length}` };
  const tokens = (await db.list(`users/${uids[0]}/pushTokens`)).filter((d) => typeof d.data?.token === 'string');
  if (!tokens.length) return { sent: 0, skipped: true, reason: 'notifications not turned on in the app' };
  const fcm = await accessToken(serviceAccount, { fetchImpl, scope: FCM_SCOPE });
  let sent = 0;
  for (const t of tokens) {
    const r = await fetchImpl(`https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`, {
      method: 'POST', headers: { Authorization: `Bearer ${fcm}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(fcmMessage(t.data.token, { title, body, tag: `${kind}-${day}` })),
    });
    if (r.ok) { sent++; continue; }
    const text = await r.text().catch(() => '');
    if (tokenGone(r.status, text)) { await db.remove(`users/${uids[0]}/pushTokens/${t.id}`); log(`Notify: removed a token the push service no longer accepts.`); }
    else log(`Notify: FCM HTTP ${r.status} ${text.slice(0, 160).replace(/\s+/g, ' ')}`);
  }
  if (sent) {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ ...state, [kind]: day }, null, 2) + '\n');
  }
  return { sent, skipped: false, reason: sent ? 'sent' : 'no token accepted' };
}
