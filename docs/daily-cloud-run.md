# Automatic daily run (NBA-26)

Runs on GitHub Actions in the **private** repo `GOZAO123/nba-betting-data`, free (about 500–700 of the 2,000 monthly minutes for private repos). Workflow: `cloud/data-repo-workflow.yml`, copied there as `.github/workflows/daily.yml`.

## Schedule (UTC)
- 11:20: after the morning Betano snapshot. Loads the previous night's results, freezes the morning board for tracking, writes the board.
- Hourly at :50 from 17:50 to 03:50: picks up the closing snapshot when it exists. Runs with nothing new stop after about a minute.

## What one run does
Last step, after the data is saved: **Betano lines health check** (NBA-41, `cloud/health-check.mjs`). When the board frozen in that run has 0 Betano player lines and ESPN lists NBA games for that day, the run fails on purpose with a clear message, so GitHub emails the owner (and pushes through the GitHub app). Only the day's first empty board fails: one alert per broken day.

0. Snapshot guard (NBA-39, see `betano-snapshots.md`): if today's morning snapshot had no player lines, fills in the first tip-off from ESPN and, from 16:00 Lisbon, lets the snapshot function retry the morning once. Never blocks the run.
1. Rebuilds the box-score store from the repo's compressed files: NBA.com seasons (`raw/nba/`, seeded once from the PC), then ESPN games (`raw/espn/`). About 3 seconds.
2. Adds finished games from ESPN (NBA.com doesn't answer cloud servers; ESPN matched NBA.com on 933 of 933 player lines, 30 Nov–7 Dec 2026).
3. Copies the last 3 days of Betano snapshots and their injury reports from Firestore.
4. Updates results tracking (`tracking/`, frozen decisions never rewritten).
5. Builds the board from the newest snapshot and writes it, with the tracking summary, to `users/{owner}/researchBoards/{slate day}` and `.../tracking`. The browser may read these; only the run writes them.

No OddsPapi request is made. The repo gains roughly 0.3 MB a night of compressed ESPN box scores.

## Secrets and permissions
- `FIREBASE_SERVICE_ACCOUNT` (private repo secret): key of the service account `nba-daily-runner`, role Cloud Datastore User. Revoke it from Google Cloud → IAM → Service accounts → Keys.
- The owner is found as the only user document in Firestore; with any other count the run writes nothing.
- Firestore rules: `users/{userId}/researchBoards/{docId}` is owner read-only (needs a rules deploy).
