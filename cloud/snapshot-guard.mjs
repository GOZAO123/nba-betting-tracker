// NBA-39: keep the Betano snapshots going when the morning snapshot has no player lines.
//
// OddsPapi's copy of Betano often has no player props yet at 11:00 Lisbon (9, 11 and 12 Dec
// 2026: game markets only, 0 player lines). The snapshot function then stores no first
// tip-off, so the closing snapshot is never scheduled, and the empty morning is never retried.
// The daily run fixes both through the function's own day record (betanoSnapshotDays), with
// no OddsPapi request of its own and no Firebase deploy:
//
//   1. no first tip-off stored  -> the earliest tip-off of the slate from ESPN's free scoreboard,
//                                  so the closing snapshot runs about 40 minutes before it;
//   2. morning had 0 lines, from 16:00 Lisbon, at least an hour before that tip-off, and the
//      function still has a morning attempt left -> clear `morningAt` once, so the function's
//      next tick (every 15 minutes) retakes the morning with its second allowed attempt.
//
// Writes go only to the fields named, and only if the record has not changed since it was read.

import snapshot from '../functions/betano-snapshot.js';

const { slateDay, lisbonParts, MAX_ATTEMPTS_PER_KIND } = snapshot;
const ESPN_SCOREBOARD = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/scoreboard';
export const RETRY_FROM_HOUR = 16;
export const RETRY_MINUTES_BEFORE_TIP = 60;

// The earliest tip-off (ISO, UTC) of a slate day from an ESPN scoreboard, or null without games.
export function firstTipoffFromScoreboard(board, day) {
  const starts = (board?.events ?? [])
    .map(event => event?.date ?? event?.competitions?.[0]?.date)
    .filter(date => typeof date === 'string' && Number.isFinite(Date.parse(date)))
    .map(date => new Date(Date.parse(date)).toISOString())
    .filter(iso => slateDay(Date.parse(iso)) === day)
    .sort();
  return starts[0] ?? null;
}

// What the guard should change on a day record. Pure, so tests need no cloud.
export function guardPlan(record, { nowMs, espnTipoff }) {
  if (!record?.morningAt) return null;                           // morning not taken yet: the function's job
  const update = {};
  const reasons = [];
  let tipoff = record.firstTipoff ?? null;
  if (!tipoff && espnTipoff && Date.parse(espnTipoff) > nowMs) {
    update.firstTipoff = espnTipoff;
    tipoff = espnTipoff;
    reasons.push(`first tip-off ${espnTipoff} from ESPN`);
  }
  const emptyMorning = (record.morningLines ?? 0) === 0;
  const attemptsLeft = (record.attempts?.morning ?? 0) < MAX_ATTEMPTS_PER_KIND;
  const { hour } = lisbonParts(nowMs);
  const beforeTip = tipoff && nowMs < Date.parse(tipoff) - RETRY_MINUTES_BEFORE_TIP * 60000;
  if (emptyMorning && attemptsLeft && !record.morningRetryAt && !record.closingAt && hour >= RETRY_FROM_HOUR && beforeTip) {
    update.morningAt = undefined;                                 // deleted: the function retakes the morning
    update.morningRetryAt = new Date(nowMs).toISOString();
    reasons.push('morning had 0 player lines: retry it');
  }
  return reasons.length ? { update, reasons } : null;
}

export async function guardSnapshots({ db, nowMs = Date.now(), fetchImpl = fetch, log = console.log }) {
  const day = slateDay(nowMs);
  const doc = await db.get(`betanoSnapshotDays/${day}`);
  const record = doc?.data;
  if (!record?.morningAt) return null;
  let espnTipoff = null;
  if (!record.firstTipoff) {
    const response = await fetchImpl(`${ESPN_SCOREBOARD}?dates=${day.replace(/-/g, '')}`, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`ESPN scoreboard returned HTTP ${response.status}.`);
    espnTipoff = firstTipoffFromScoreboard(await response.json(), day);
  }
  const plan = guardPlan(record, { nowMs, espnTipoff });
  if (!plan) return null;
  await db.update(`betanoSnapshotDays/${day}`, plan.update, { updateTime: doc.updateTime });
  log(`Snapshot guard ${day}: ${plan.reasons.join('; ')}.`);
  return plan;
}
