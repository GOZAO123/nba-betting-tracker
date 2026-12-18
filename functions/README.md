# NBA Betting Tracker: Firebase Functions

Firebase project `nba-betting-tracker-3979d`, region `europe-west1`, Node.js 22.

Since NBA-33 (10 Dec 2026) the backend is **one scheduled function**:

| Function | What it does |
| --- | --- |
| `betanoSnapshotTick` | Every 15 minutes; reads the first tip-off from ESPN, then takes 4 pre-game Betano snapshots (2h30, 1h30, 45 and 15 minutes before it, at most 2 attempts each; NBA-40). Saves lines, the gzipped raw response and ESPN's injury report to Firestore, then starts the GitHub daily run in `nba-betting-data`. |

- OddsPapi requests go through the shared, transactional **6 per UTC day** guard (`reserveDiagnosticRequests`).
- Secrets: `ODDSPAPI_API_KEY`, `GITHUB_DISPATCH_TOKEN` (Secret Manager). Never logged.
- `betano-lines.js`, `espn-injuries.js` and `betano-catalogue.json` are also used by the research code (`odds/`, `cloud/`, `history/`).

## Checks
```
npm run lint
npm test
```

## Deploying
Only when the owner runs a launcher Claude has prepared (running it is the approval), and only named functions. `betanoSnapshotTick` also runs the hockey odds tick (`hockey-odds.js`, 18 Dec 2026):
```
firebase deploy --only functions:betanoSnapshotTick --project nba-betting-tracker-3979d
```
Never a project-wide `firebase deploy`.

### From a phone (Google Cloud Shell)
When the PC isn't available: open `shell.cloud.google.com` in the phone's browser (desktop mode), signed in with the project owner's Google account, then:
```
gh auth login            # GitHub.com, HTTPS, "Login with a web browser": enter the code shown
gh repo clone GOZAO123/nba-betting-tracker && cd nba-betting-tracker
git log -1 --oneline     # the expected commit
firebase deploy --only functions:betanoSnapshotTick --project nba-betting-tracker-3979d
```
If `firebase` asks to sign in: `firebase login --no-localhost` and follow the link. Never a project-wide deploy.
