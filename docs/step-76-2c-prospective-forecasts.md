# Step 76.2C — Prospective forecast preservation

Freeze one observation from an existing verified local collector export:

```text
node tools/prospective-forecast.mjs freeze export.json request.json new-forecast-directory
node tools/prospective-forecast.mjs reconcile forecast-directory actual-evidence.json new-confirmation.json
```

The freeze request supplies `datasetKind`, `evidenceMode: "strict_point_in_time"`, `observationDigest`, `target`, `cutoff`, `history`, and optionally `archiveCoverage`. Target fields are `eventId`, `athleteId`, `teamId`, `opponentId`, `scheduledStartAt`, `season`, `phase` (currently `regular`), and `seasonSourceRef`. Actual start is initially unknown. Historical appearances use the existing strict archive contract. The verified collector export and the request must agree on dataset kind, linked identity and scheduled start. The original captured quote remains bookmaker-unverified.

All timing fields use UTC epoch milliseconds. Bookmaker capture and the bound verified pregame scoreboard observation must precede cutoff. Cutoff cannot be after local invocation. The deadline is the earlier of five minutes before scheduled start and five minutes after the pregame observation. Both local generation after calculation and local preservation after the forecast file is flushed and closed must be strictly before that deadline. The production CLI uses the local system clock. The programmatic test clock is confined to synthetic exports and is identified in the artifacts.

The output directory must be new. `forecast.json` holds the frozen record and its SHA-256 fingerprint. `publication.json` binds that fingerprint to the post-flush preservation timestamp. Both use exclusive file creation. A failure can leave an incomplete directory. Without a valid publication receipt the forecast cannot be reconciled. The filesystem and local Windows clock are owner-controlled. The fingerprints cover the JSON-serialized records and detect inconsistent bytes or links. They provide no independent proof of when the files were written or who wrote them. The file flush does not guarantee directory metadata durability after power loss.

For reconciliation provide `schemaVersion: 1`, `status` (started, unknown, postponed, or rescheduled), the same event, athlete, teams, season and phase, the scheduled start, and, for confirmation, `actualStartAt`, `observedAt` and `sourceRef`. The start must be strictly later than generation and preservation. The supplied source observation cannot precede actual start or lie in the local future. Early starts invalidate prospective eligibility. Missing evidence stays unconfirmed. Postponement, rescheduling and contradictory identity cannot confirm the original forecast. Reconciliation writes a separate exclusive file and leaves the original probabilities intact. It checks linkage and supplied provenance. Source authenticity and outcome settlement are outside this operation.

The deployed Research Center schema requires an actual target start. Frozen forecasts stay local and outside dashboard imports. A future schema version can introduce explicit scheduled and optional actual start fields, link the confirmation receipt, and label pending or invalidated timings in the UI. Validated recommendations remain zero.

Genuine use requires a complete offline export from the pinned collector while the linked pregame snapshot is fresh, an accurate local clock, verified target season metadata, and sufficient strict historical archive coverage for the requested models. Later confirmation requires independently sourced actual-start evidence. The test suite uses synthetic inputs exclusively.
