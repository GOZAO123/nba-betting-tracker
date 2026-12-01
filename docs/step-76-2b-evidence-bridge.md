# Step 76.2B — Offline collector evidence bridge

This local tool connects a pre-existing, explicitly supplied export to the production Research Center report contract. The collector runtime, application, service worker, and Firebase are unused.

## Local input

Run with Node 22 from a repository whose local Git objects include collector source commit `cee5dab880d070b9df2c00c4acd57474f654108b`:

```powershell
node tools/offline-evidence-bridge.mjs C:/private/bridge-context.json C:/private/new-output C:/private/export.json
```

The output directory must be new. Use a user-private location for the original export, context and audit. On Windows, privacy depends on inherited directory ACLs. Import only `report.json` into Research Center. Repeat the command with another explicitly supplied export path as needed, up to 32. The program performs no fetch or Git network operation.

The context file is bounded to 8 MiB and contains:

- `schemaVersion: 1`, `datasetKind` of `synthetic` or `historical`, one `evidenceMode` matching the existing ranker, and UTC epoch-millisecond `reportCutoff`.
- `targets` keyed by unique `eventId` and `athleteId` pairs. Each target requires exact string `teamId` and `opponentId`, explicit NBA season ending year `season`, `phase` of `regular`, attested `actualStartAt`, prediction `cutoff`, and a non-sensitive `sourceRef` documenting actual start and target context. Optional `archiveCoverage` follows the ranker's existing attestation format.
- `historyByAthlete` maps exact ESPN athlete IDs to normalized historical evidence. Supply explicit season, phase, actual event dates, Final and participation evidence and source observation metadata as required by the published strict or retrospective adapter. A strict run requires archived pre-cutoff availability. A retrospective run uses retrospective evidence with verified pre-cutoff completion and keeps its availability limitations. The bridge never rewrites those labels or timestamps.

`generateEvidenceBridgeReport({ exportFiles, context, repository? })` is the synchronous, file-based API and returns the three output objects in memory. The optional Git repository directory defaults to the bridge checkout. It controls where to find the pinned Git object and never changes the source commit. The collector's `verifyFile` checks original export semantics and quotas. A bounded reread must match the verifier's file SHA-256 before mapping. The small verifier dependency list is extracted from Git blobs to a private temporary directory and removed afterward. No collector installation, signing material, runtime, or database is loaded.

## Mapping and outputs

Only verified completed observations can enter the ranker. Source-only and noncompleted operations are diagnostic records. The verified event/team pair and reviewed athlete linkage come from the collector export. The bridge corroborates the exact team and opponent against the target context and requires collector season type 2 for regular season. The scheduled start remains in the audit. It never substitutes for actual start. A candidate requires the original capture time strictly before cutoff, cutoff strictly before both scheduled and independently supplied actual start, and cutoff at or before report cutoff. For a live prospective game where actual start is still unknown, the output abstains with `actual_start_evidence_unavailable`. This interface cannot represent that target without an unsupported assertion.

All eight ranker families can map when the pinned collector verifier permits them. The current collector enforces half-point full-game lines. Integer-line exports are rejected by that verifier even though the Research Center supports integer lines from other sources. Repeated observations of the same event, athlete, market family, line and exact capture time are excluded across input files. Conflicting prices or linkage quarantine the duplicates. Distinct capture times remain eligible. Any verified input classification mismatch aborts the run before writing a report. Synthetic exports use the synthetic line kind and cannot contribute to a historical report.

- `report.json` is the complete, validated Research Center version 1 ranking report. It contains line source references and timing, normalized features and probabilities, and zero validated recommendations. The bridge enforces the browser import cap of 300 observations and 2 MiB.
- `audit.json` privately retains original line and selected price tokens, both numeric outcome prices with their source fields, selected side, original timestamp, scheduled and actual times, identity, and source references and digests. The original source export remains the authoritative retained evidence. Genuine records retain **OddsPapi-reported Betano PT observation** and **UNVERIFIED** bookmaker status. Synthetic rows carry no genuine attribution. Digest verification establishes export consistency and no independent source authentication.
- `diagnostics.json` identifies rejected exports and operations, duplicate or unrepresentable captures, and ranker abstention codes. Rejected files and observations stay outside the report's ranked rows. Valid partial or insufficient research rows stay visible.

## Verification and prerequisites

The test exports in `tests/fixtures/evidence-bridge` are entirely synthetic. They were generated from the pinned collector fixture and pure selection/export helpers using in-memory fixture rows. A second valid price on the same captured line and a source-only/cancelled archive exercise conflict and incompleteness cases. Run `node --test tests/offline-evidence-bridge.test.mjs`.

A genuine run still requires an owner-supplied export independently approved for local handling, a corroborated actual target start with explicit season and phase, and suitable normalized historical evidence with provenance. The existing source availability limitation remains. This tool neither authenticates live provider data nor upgrades retrospective evidence to strict evidence.
