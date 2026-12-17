# Automatic Betano snapshots (NBA-40, was NBA-19)

Owner-approved on 8 December 2026 (NBA-19: morning + closing), changed on 12 December 2026 (NBA-40): four pre-game OddsPapi snapshots of all Betano PT NBA player lines a day, run by a Firebase scheduled function, within the 0 € budget. Reason for the change: OddsPapi's copy of Betano often had no player props at 11:00 (9, 11 and 12 Dec), although betano.pt had them by 06:00–07:00, so the morning request was mostly wasted. A board shortly before the games also knows far more of the day's injury news.

## Bookmaker: bwin.pt since 12 Dec 2026 (NBA-42)

From 11 Dec 2026 OddsPapi had no Betano site at all for new NBA games (290 bookmakers listed for POR–ATL on 12 Dec, none of them Betano), while bwin.pt (also licensed in Portugal) had about 400 player prices per game. The owner switched the project to bwin.pt and holds an account there. The snapshots ask for `bwin.pt`; older files hold `betano.pt` data and are read with the bookmaker they contain (`BOOKMAKERS` in `functions/betano-lines.js`). File and collection names keep "betano" for continuity. Results up to 10 Dec are Betano prices, results from 13 Dec are bwin.pt prices. **Betano watch:** once per game day, right after the first saved snapshot, the function makes one extra request for `betano.pt` and stores only counts in `betanoSnapshotDays/<day>.bookmakerWatch` (games, lines, open lines). The daily run copies them to `tracking/bookmaker-watch.json` in the data repo. Normally 5 requests a game day (about 155 a month). bwin.pt's own rule (checked by the owner on 12 Dec): void if the player doesn't play, overtime counts, official stats. Settlement still follows the rule "a player who took the court counts as played, void only if he didn't play"; bwin.pt's own rule is to be confirmed by the owner.

## Betano first, bwin.pt as the backup (NBA-42, 16 Dec 2026)

Owner's decision on 16 Dec 2026: Betano offers 8 markets against bwin.pt's 4, so it comes first whenever OddsPapi has it. The **first snapshot of each slate day decides the bookmaker for the whole day**:

* It asks `betano.pt`. If Betano has open two-sided player lines in **at least half of the slate's games** (ESPN's game count, rounded up, at least 1), that response *is* the snapshot. The day is Betano and the later snapshots ask Betano too: 4 requests.
* Otherwise (too few games, an HTTP or network error, or a response that can't be read), the Betano counts are kept as the day's `bookmakerWatch`. The same tick then asks `bwin.pt`, and the day is bwin.pt: 5 requests.
* The choice is stored as `betanoSnapshotDays/<day>.bookmaker`. A day that already had a snapshot before this rule was deployed stays on bwin.pt. One bookmaker per day keeps morning and closing prices comparable, and keeps the requests within the 6-a-day guard.
* `bookmakerWatch` now also records `openGames`, `espnGames` and `used`. For an unreadable response it records `responseBytes` and the kind of problem (`not JSON` or the top-level keys), never the text.
* Each snapshot document records its real `bookmaker`. Each newly frozen board in the data repo records `bookmaker` too, and the model race splits by it. Boards frozen before 16 Dec have no field and are dated: Betano up to 10 Dec, bwin.pt from 13 Dec.
* NBA-47 (17 Dec 2026): a game listed in the reply without odds for the bookmaker is skipped. Before, one such game made the whole reply unreadable (`format`, `unexpected array` on 15 and 17 Dec), and the day fell back to bwin.pt. An unreadable reply now also records `cause`: the reader's error type and message, cut short, never the reply, URL or key.
* Known limit: on a Betano day, a later snapshot that comes back empty stays empty (no switch mid-day). The health check then reports it.

## What runs

`betanoSnapshotTick` (europe-west1) wakes every 15 minutes, Lisbon time. While the day has no stored first tip-off, it reads ESPN's free scoreboard (at most hourly) and stores the earliest game of the slate day that has not started (`firstTipoff`, `games`). It calls OddsPapi only when a snapshot is due:

| Snapshot | When | Used for |
| --- | --- | --- |
| `early` | 2h30 before the first tip-off | the first board: the decision that is tracked |
| `mid` | 1h30 before | line movement |
| `final` | 45 minutes before | latest injury news |
| `closing` | 15 minutes before | closing prices for tracking (CLV) |

- The slate day runs 06:00 to 06:00 Lisbon, like the app's checklist.
- Each snapshot has its own window, until the next one starts, with at most 2 attempts in it. A missed window is skipped, never taken late.
- Normally 4 requests a day: about 124 of the 250 free monthly requests. Every request also goes through the shared 6-a-day guard (`_internal/oddsPapiDailyDiagnosticBudget`, per UTC day), which fails closed.
- A day without NBA games needs no OddsPapi request at all.
- Games later in the evening get their snapshots on the first game's timing, so their "closing" is not their exact closing line.

### Empty morning snapshots (NBA-39, 12 Dec 2026; superseded by NBA-40 once deployed)

With the pre-game snapshots there is no `morningAt`, so this guard does nothing; it stays as a fallback while an older function is deployed.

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
