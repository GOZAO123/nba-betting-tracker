# Automatic Betano snapshots (NBA-19)

Owner-approved on 8 December 2026: two automatic OddsPapi snapshots of all Betano PT NBA player lines a day, run by a Firebase scheduled function, within the 0 € budget.

## What runs

`betanoSnapshotTick` (europe-west1) wakes every 15 minutes, Lisbon time. It calls OddsPapi only when a snapshot is due:

| Snapshot | When |
| --- | --- |
| Morning | first tick from 11:00 Lisbon |
| Closing | about 40 minutes before the slate's first tip-off (from the morning snapshot) |

- The slate day runs 06:00 to 06:00 Lisbon, like the app's checklist.
- A day without NBA games needs only the morning request.
- Each snapshot is tried at most twice (one retry), so a day costs 2 requests normally and 4 at worst. Every request also goes through the shared 6-a-day guard (`_internal/oddsPapiDailyDiagnosticBudget`), which fails closed.
- 2 a day × 31 days = 62 of the 250 free monthly requests, leaving room for manual tests.
- Games later in the evening get their closing snapshot at the same time as the first game, so it is not their exact closing line.

### Empty morning snapshots (NBA-39, 12 Dec 2026)

OddsPapi's copy of Betano often has no player props yet at 11:00 (9, 11 and 12 Dec: game markets only, 0 player lines, about 15 KB), while betano.pt already shows them. An empty morning stored no first tip-off, so the closing snapshot never ran, and it was never retried. The daily run (`cloud/snapshot-guard.mjs`) now repairs the day record `betanoSnapshotDays/<day>`, with no OddsPapi request of its own and no Firebase deploy:

- **No first tip-off stored:** it writes the slate's earliest tip-off from ESPN's free scoreboard, so the closing snapshot runs about 40 minutes before it.
- **Morning had 0 player lines:** once a day, from 16:00 Lisbon and at least an hour before tip-off, while the function still has a morning attempt left, it deletes `morningAt` and sets `morningRetryAt`. The function's next tick retakes the morning with its second allowed attempt. At most 1 extra request on empty days (worst case still 4 a day, under the 6-a-day guard).
- Writes touch only those fields, and only if the record has not changed since it was read.

## Where the data goes

Firestore, server-only (browser rules deny everything outside the checklist and the ledger):

- `betanoSnapshots/{slateDay}-{kind}`: fixtures, decoded lines (player, market, line, over/under prices, open flag), counts, and market IDs the catalogue doesn't know.
- Each snapshot also keeps the ESPN injury report as it was at that moment (`injuries`: name, team, status), so later evaluation only uses what was known before tip-off. An ESPN failure is recorded and never blocks the snapshot.
- `betanoSnapshotsRaw/{slateDay}-{kind}`: the full OddsPapi response, gzipped, when it fits in one document (about 50 KB for a 2-game night).
- `betanoSnapshotDays/{slateDay}`: when each snapshot was taken, attempts, first tip-off and the last error (HTTP status only).

Logs carry counts only: no key, URL, player names or prices.

## Market catalogue

`functions/betano-catalogue.json` is the compact catalogue (248 market IDs, 20 KB) from `/v4/markets` on 8 December 2026. It is not refreshed automatically (the full catalogue is a 21 MB request). Each snapshot counts market IDs it doesn't recognise; if that count grows, refresh it with `test-oddspapi-markets.bat` on the PC.

## Free-tier check

- Cloud Scheduler: 3 free jobs per billing account. This adds the second job (with `ledgerAutoSettleProspective`), if that one is deployed.
- Cloud Functions: about 2,900 invocations a month, far under the free 2 million.
- Firestore: about 3,000 reads and a few hundred writes a month, far under the free daily quotas. Storage grows by roughly 0.1–0.5 MB a day, depending on the number of games.

## Before it can run

1. The owner adds the current OddsPapi key as a new version of the `ODDSPAPI_API_KEY` secret and disables version 1.
2. The owner approves deploying only this function: `firebase deploy --only functions:betanoSnapshotTick`.
