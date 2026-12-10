# NBA Betting Tracker: Firebase Functions

Firebase project `nba-betting-tracker-3979d`, region `europe-west1`, Node.js 22.

Since NBA-33 (10 Dec 2026) the backend is **one scheduled function**:

| Function | What it does |
| --- | --- |
| `betanoSnapshotTick` | Every 15 minutes; acts only when a Betano snapshot is due (11:00 Lisbon and about 40 minutes before the first tip-off, at most 2 attempts each). Saves lines, the gzipped raw response and ESPN's injury report to Firestore, then starts the GitHub daily run in `nba-betting-data`. |

- OddsPapi requests go through the shared, transactional **6 per UTC day** guard (`reserveDiagnosticRequests`).
- Secrets: `ODDSPAPI_API_KEY`, `GITHUB_DISPATCH_TOKEN` (Secret Manager). Never logged.
- `betano-lines.js`, `espn-injuries.js` and `betano-catalogue.json` are also used by the research code (`odds/`, `cloud/`, `history/`).

## Checks
```
npm run lint
npm test
```

## Deploying
Only when the owner runs a launcher Claude has prepared (running it is the approval), and only named functions:
```
firebase deploy --only functions:betanoSnapshotTick --project nba-betting-tracker-3979d
```
Never a project-wide `firebase deploy`.
