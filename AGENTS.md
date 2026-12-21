# Guidance for AI assistants and contributors: NBA Betting Tracker

A personal NBA player-prop **research assistant**. It forecasts player stats, scores Portuguese bookmaker lines (Betano first, bwin.pt as the backup), tracks results honestly, and can always recommend nothing. Bets are placed only by the owner, by hand. Nothing here promises profit.

This is an **existing, working application**. Make small, testable changes. Never restart, rewrite or reorganise it without a demonstrated need and the owner's approval.

## Where things are tracked
- **Planning:** Linear, team NBA, project **Research Assistant v2** (milestones M1–M7). Each piece of work has an `NBA-<n>` issue. Read the relevant issue and its comments before starting, and leave a short comment when a step is done. GitHub issue #1 is historical only.
- **Owner's notes:** an Obsidian vault on the owner's PC (`F:\Documents\NBA Betting Tracker\Notes`), with pages such as Rules, Roadmap, Folder map, Cloud daily run and Results tracking. Keep it up to date when the way things work changes.
- **Write-ups in this repo:** `docs/` (for example `betano-board.md`, `betano-snapshots.md`, `daily-cloud-run.md`, `history-store.md`, `final-holdout-protocol.md`).

## Repositories and services
| What | Where |
| --- | --- |
| Code, web app, functions | `GOZAO123/nba-betting-tracker` (public). The app is `index.html` on GitHub Pages from `main`. |
| Cloud data and daily run | `GOZAO123/nba-betting-data` (private). `raw/nba` (NBA.com seasons, gzipped), `raw/espn` (ESPN box scores), `tracking/` (frozen boards, closing prices, decisions), `state.json`, `.github/workflows/daily.yml` |
| Backend | Firebase project `nba-betting-tracker-3979d`, Cloud Functions **Node.js 22**, region `europe-west1`, Firestore. The project ID is **not** permission to touch production. |
| Owner's PC | Clone at `F:\Documents\GitHub\nba-betting-tracker`. Its `data\` folder (SQLite store, models, local boards) is **not in Git**. One-click launchers in `F:\Documents\NBA Betting Tracker\Scripts`, each writing a `.log` next to itself. |

## How the system works today (Dec 2026)
- **Snapshots:** the scheduled function `betanoSnapshotTick` takes 4 pre-game snapshots a day through OddsPapi (NBA-40): 2h30, 1h30, 45 and 15 minutes before the first tip-off (from ESPN), with at most 2 attempts each. **Bookmaker (NBA-42, 16 Dec 2026):** the day's first snapshot asks `betano.pt`. If Betano has open lines in at least half of the slate's games, Betano serves the whole day (4 requests). Otherwise `bwin.pt` does (PTS, REB, AST, 3PT only; 5 requests). The choice is stored in `betanoSnapshotDays/<day>.bookmaker` and `bookmakerWatch`, and newly frozen boards record `bookmaker`. Price history: Betano until 10 Dec, bwin.pt 13–15 Dec, Betano-first from 16 Dec. Each snapshot saves the lines, the gzipped raw response and ESPN's injury report to Firestore (`betanoSnapshots`, `betanoSnapshotsRaw`, `betanoSnapshotDays`). File and collection names keep "betano" for continuity.
- **Daily run:** right after each saved snapshot, the function starts `daily.yml` in `nba-betting-data` (`workflow_dispatch`, fine-grained token in the secret `GITHUB_DISPATCH_TOKEN`). The GitHub schedule stays as a fallback. The run (`cloud/daily-run.mjs`):
  1. rebuilds the store and adds new games from **ESPN** (NBA.com blocks cloud servers);
  2. copies the snapshots;
  3. freezes and settles boards (`odds/track-results.mjs`);
  4. writes `users/{uid}/researchBoards` for the app.

  Bump `RUN_FORMAT` in `cloud/daily-run.mjs` when a run should do one full pass after a code change.
- **App (by sport since 21 Dec 2026):** bottom bar 🏠 Today (both sports at a glance, 🔔 notifications) · 🏀 NBA (Board · Games · Results) · 🏒 Hockey (Board · Results). The last page is remembered; links like `#hockey/results` open a page. Long explanations fold into "ⓘ How to read this". The NBA run writes `researchBoards/results` and `results-YYYY-MM`; the hockey run writes `researchBoards/hockey`. The backend is one function, `betanoSnapshotTick` (plus the hockey odds function). The only browser write is the push-notification token (`users/{uid}/pushTokens`, NBA-69).
- **Board:** every open player line of the day's bookmaker in PTS, REB, AST, 3PT, PR, PA, RA and PRA (bwin.pt: the first four only) is scored by the tuned model (best-v2, fitted on 2025-26). Probability = 50% model + 50% the bookmaker's margin-free price. Highlights need value of at least +3%, one per player and market, and never for role changes or uncertain or out injury status. The app's **🎯 Board** tab (first and default) shows boards per day, results and tracking. It is read-only.
- **Tracking only, never picks:** shadow board D and the disagreement table (NBA-35), the model race (NBA-41, `odds/shadow-race.mjs`, prospective from the 17 Dec slate) and the official board by bookmaker period for the 24 Dec review (NBA-40, `odds/bookmaker-split.mjs`). All are in `tracking/results.md` and `results.json` in nba-betting-data. Race models and scoring are fixed: a change is a new board with its own start date.

## Working method
1. Read the Linear issue, the relevant code and recent commits on `main`.
2. Work on a short-lived branch `claude/<issue>-<topic>` (other agents: their own prefix). One focused change per pull request; no review ZIPs or patch files.
3. Run the checks below and report exactly what ran. Never claim a test passed if it was not run.
4. Open a pull request with a plain summary, risks and checks.
5. **Merging:** since 9 Dec 2026, the owner allows Claude to merge its own pull requests once checks pass. Other agents leave the merge to the owner. Merging never deploys Firebase.
6. **Deploys** (functions, Firestore rules, secrets, scheduled jobs) happen only when the owner runs a launcher Claude has prepared. Running it is the approval. Read its `.log` afterwards.
7. Comment on the Linear issue and update the owner's notes when something changes how things work.

## App invariants
- Times in **Europe/Lisbon**, 24-hour **HH:mm**. The slate and checklist day rolls over at **06:00 Lisbon**, not midnight.
- Preserve desktop and Android behaviour, viewport and zoom rules, Google sign-in, cloud sync, ESPN identity checks, and any path unrelated to the task.
- **When `index.html` or any app shell file changes, update its SHA-256 digest in `SHELL_ASSETS` and bump `APP_CACHE` in `sw.js`.** Otherwise installed apps keep serving the old page.
- Avoid unnecessary ESPN and Firestore requests; cache and bound operations.

## Security
- **Never** ask for, show, log or commit API keys, tokens, Firebase credentials, service-account keys, or the owner's Firebase UID. Secrets live only in Google Secret Manager (`ODDSPAPI_API_KEY`, `GITHUB_DISPATCH_TOKEN`), GitHub Secrets (`FIREBASE_SERVICE_ACCOUNT` in `nba-betting-data`), or hidden prompts on the owner's PC.
- **Never** perform production Firebase deploys, destructive changes or live Firestore writes outside the approved paths without the owner's explicit OK. Develop with mocks, synthetic fixtures and read-only inspection. The approved automatic writes are `betanoSnapshotTick` and the daily run.
- Firestore rules: the owner has **read-only** access to `users/{uid}/researchBoards/{doc}`; everything else is denied to browsers. Do not add broad overlapping allow rules.
- The old research ledger and checklist were retired in NBA-33 (Dec 2026). The ledger's records are exported in `nba-betting-data/exports/research-ledger.json`. Don't bring back browser writes or callable functions without the owner's approval.

## Cost and quota
- **Budget is €0.** Anything that could cost money is raised with the owner first.
- **OddsPapi:** free plan, 250 requests a month, server-enforced at most **8 upstream requests per UTC day** (raised from 6 by the owner on 18 Dec 2026, `functions/oddspapi-budget.js`). Approved automatic use: the NBA pre-game snapshots, 4 a day (NBA-40, 12 Dec 2026), plus 1 on days when Betano falls back to bwin.pt (NBA-42, 16 Dec 2026); and **hockey** (18 Dec 2026): a one-time setup of 3 requests (done), then 2 requests a day at ~12:00 Lisbon with Betano's odds for 10 leagues, 5 per request (`functions/hockey-odds.js`); plus free `/v4/historical-odds` calls the next morning for closing prices (no quota). Hockey may only use requests left after keeping 5 free for the NBA, and at most 3 a day. Any other automatic or scheduled bookmaker collection needs new approval. Never use real OddsPapi requests as tests.
- GitHub Actions, Pages, Firebase free allowances, ESPN and NBA.com are the free services in use. Keep within them.

## Research integrity
- Never fabricate odds, availability, stats, results, model accuracy, edges, expected value or ROI. Say clearly that any edge is **unproven until tracking shows it**.
- **Prospective (point-in-time):** boards and forecasts are frozen before tip-off, with strict timestamps, and never changed afterwards. A snapshot without player lines is never frozen as the day's decision.
- **Retrospective backtests:** completed games may be replayed, but each forecast may use only games from earlier dates. Reports say which kind they are.
- **Holdout:** a season reserved as holdout is used once, at the end (see `docs/final-holdout-protocol.md`). No model is promoted on one good result: gains need intervals and enough games.
- **Settlement fails closed:** a DNP, missing or contradictory ESPN stats, a postponed game, missing minutes, non-Final status or an ID mismatch is **void or pending, never a loss or a win**.
- Betano offers are observed through OddsPapi, not bookmaker-verified. Show sample sizes, intervals, correlation across markets and calibration limits. Raising the model's weight above 50% needs tracking evidence first.
- Synthetic test data stays separate from real data.

## Checks before a pull request
- **Research and cloud code:** `node --experimental-vm-modules --test tests/*.test.mjs`
- **Functions:** `npm run lint --prefix functions` and `npm test --prefix functions`. New files go into both scripts in `functions/package.json`.
- **Frontend:** `node --test tests/research-dashboard.test.cjs` (it also runs `node --check` on **every inline script** in `index.html`, module scripts included).
- **App in a browser (NBA-29):** `node --test tests/app-smoke.browser.test.mjs` (needs `playwright-core` and Chrome; CI installs the driver and uses the runner's Chrome). It loads the app at phone and desktop width with fake Firebase/ESPN data and fails on any script error. Check the startup order: an initialisation-order bug has blanked the app before. Render at phone width when the layout changes.
- CI runs the same three groups (`.github/workflows/*-checks.yml`).
- Say plainly what still needs a browser, the emulator or the owner's live check.
