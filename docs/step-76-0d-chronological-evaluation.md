# Step 76.0D — Chronological model evaluation

`evaluatePlayerProjections({ protocol, historyByAthlete, outcomes, archiveCoverage })` is a pure offline ES module export. Run each evidence mode separately.

## Input and target selection

- `protocol` is finite JSON. Set `schemaVersion: 1`, `modelSet: 'point-v1'`, `datasetKind` to `synthetic` or `historical`, `cutoffPolicy: 'explicit_pre_start'`, and `outcomePolicy: 'verified_final_played_v1'`. The model-set identifier resolves to the frozen parameters returned by the evaluator.
- Set one `evidenceMode`, either `strict_point_in_time` or `retrospective_chronological`, one NBA `phase` supported by the adapter, the permitted training and target `seasons` by ending year, the `markets` to evaluate, and `period: { from, until }` as a half-open interval for target starts. Training can predate the evaluation period.
- Freeze `targets` before inspecting outcomes or model eligibility. Each target has `eventId`, `athleteId`, `teamId`, `season`, actual `startAt`, and explicit `cutoff` strictly before that start. Times are UTC epoch milliseconds. The caller verifies the event schedule and athlete/team cohort. Duplicate athlete/event pairs, inconsistent start or season for the same event, and more than two target teams for an event reject the protocol.
- Set positive integer reporting thresholds `minPairs`, `minGroupPairs`, `minPlayers`, and `minTeams`. These provisional floors should be fixed in advance. Missing forecasts, outcomes and known coverage gaps remain in the cohort.
- `historyByAthlete` maps exact athlete IDs to arrays of Step 76.0C evidence records. Training follows the athlete across teams within the configured seasons and phase. A current target's event ID is excluded even if its claimed time is earlier. Training rows linked to a different predeclared event must agree with known event metadata. Later targets may use earlier targets' games if independently supplied as eligible history. The outcome feed never feeds forecasts.
- Optional `outcomes` contains one envelope `{ eventId, athleteId, evidence }` per declared target, where `evidence` is an array of independent Step 76.0C-shaped event and result records. Use verified final results and exact event, athlete, team, start, phase and season linkage for scoring. Preserve conflicting copies in the envelope. Equivalent Final copies are accepted and contradictory outcomes fail closed. Explicit DNP, missing or invalid values, postponement, incomplete results, identity conflicts and missing outcomes stay in the report. Combined outcomes use the same game's valid components. No DNP is scored.
- Optional `archiveCoverage` contains one envelope `{ eventId, athleteId, attestation }` per target. An absent attestation or `{ status: 'unknown' }` means unknown. For `complete` or `known_incomplete`, supply a `sourceRef` and chronologically ordered `appearanceIds` of up to 20 appearances. A complete attestation must independently establish the actual latest appearances in scope finished before cutoff, or exhaustively establish fewer than 20. The engine classifies complete history only when those IDs exactly match the latest admitted played records. Discrepancies report missing and unexpected IDs. Known incomplete and unknown histories can still produce forecasts from admitted samples, with their archive status carried alongside. Missing rows imply neither injury nor DNP.

## Evidence modes

Strict mode uses the published adapter and feature profile. It requires verified Final and participation evidence and an archived observation of those exact final statistics strictly before cutoff. A separately verified completion time is preserved when available. Scope checks precede selection, and late corrections do not revise earlier forecasts. Source custody and the authenticity of observations and coverage attestations belong to the caller.

Retrospective mode accepts separately labeled `retrospective_download` records with exact verified completion strictly before cutoff. It preserves any observation time, even when the download occurred later, and excludes values explicitly known to have become available at or after cutoff. The adapter quarantines conflicting eligible retrospective copies, including contradictory athlete, event, or team linkage, within the retrospective mode. The evaluator passes the normalized entries to the separate retrospective feature entry point, which admits them by verified completion and shares the same feature calculations and M3 projection function as strict mode. The feature profile, projection and report explicitly mark retrospective provenance. Completion, observation and availability retain their separate meanings. Historical revisions with unknown availability may still affect this analysis. Metrics from these two modes are never pooled.

## Frozen point models

| Model | Formula and coverage |
| --- | --- |
| M0 | Mean of the last 20 supplied eligible played appearances, requiring 20 valid market values inside that window |
| M1 | Mean of the last five supplied eligible played appearances, requiring five valid market values inside that window |
| M2 | The `adjustedMean` from the existing `btMinutesAwareForecast` in `index.html`. Use the last 12 valid market values and require finite minutes in (0, 60] in each. Let M12 and M4 be the average minutes in the 12-game window and its most recent four, and R12 and R4 the corresponding total production divided by total minutes. Expected minutes are 0.65 × M12 + 0.35 × M4, constrained first to 85–115% of M12 and then to 1–48 minutes. Multiply by 0.7 × R12 + 0.3 × R4. |
| M3 | Published `minutes-rate-v1` with its existing windows, weights, clamps and coverage floors. Its full configuration and per-target feature coverage are retained. |

M0 and M1 hold appearance membership fixed and abstain if a market value is missing inside that window. All four models share the same ordered admitted played appearances. M2 selects valid market values first, as the existing walk-forward function does, so its 12 observations can extend farther back when a value is missing. All four models condition on participation. The adapter applies stricter identity and evidence rules than the existing UI research path. The compatibility test runs the existing inline calculation against the same eligible 12-game sample.

## Metrics and output

The report includes the exact protocol, fixed model parameters, cloned source evidence, chronological targets and cutoffs, archive status, admitted historical records and provenance, training-window IDs, frozen forecasts and abstentions, scored outcome status and value, and metrics keyed by market.

For each model, forecast coverage divides forecasts by all declared targets. Eligible-outcome coverage divides scored forecasts by eligible outcomes. Error is forecast minus actual. MAE averages absolute errors. RMSE is the square root of the mean squared errors. Mean signed error preserves the sign. An empty denominator yields null.

Each M3 comparison uses exactly the targets with an eligible outcome and a forecast from both models. It includes both models' metrics, pair IDs, and challenger minus baseline absolute errors. Positive differences favor the baseline on that sample. Player and team summaries show each group's paired metrics. The equal-weight delta averages group mean absolute-error differences across groups reaching the group floor. It is null until enough players or teams qualify. Teams are the verified target teams. Within each team, paired targets receive equal weight. The final team-balanced delta weights the eligible team averages equally. Values below the model/comparison floor may be shown descriptively with an explicit insufficient status. A reporting floor provides no significance or promotion rule. Market results remain separate, and repeated or correlated observations are not treated as independent.

## Hand-checkable synthetic example

Suppose target A finishes with 30 PTS. Its preceding 15 games each produced 10 PTS and its five recent games each produced 30 PTS, all in 20 minutes. M1 forecasts 30 and M3 forecasts 15. Target B finishes with 100 PTS and has only five eligible games averaging 10 PTS. M1 forecasts 10 while M3 abstains. The unpaired MAEs are 45 for M1 and 15 for M3. The common sample has one target, on which the MAEs are 0 for M1 and 15 for M3. The paired M3 minus M1 delta is +15, with insufficient sample under a two-pair floor. This fixture establishes arithmetic and the need for pairing.

## First genuine evaluation dataset

1. Freeze a target manifest for a single NBA phase, defined calendar span, exact event IDs, cutoff rule, and a predeclared athlete sampling frame independent of availability and results. Reserve a later contiguous block for the final held-out comparison.
2. Inventory authenticated, timestamped historical snapshots. Build independent per-target appearance attestations and record exact archive gaps. Preserve the normalized originals and revisions. Use a separate verified final-outcome feed and keep missing targets visible in the denominator.
3. Start with a data coverage report by market, team, and player. Publish strict and retrospective reports separately if both modes are used. Predeclare sample floors, and report paired errors and uncertainty methods that account for repeated athletes, shared events, and correlated markets before considering model changes.

The evaluator does not provide inferential confidence intervals, probability calibration, or net returns. Revision uncertainty, missing archives, selection effects, and differences in model eligibility limit interpretation. Synthetic runs are explicitly labeled software validation.

Run the new suite and its dependencies with Node 22:

```text
node --experimental-vm-modules --test tests/chronological-evaluation.test.mjs tests/player-statistical-features.test.mjs tests/player-projection.test.mjs
node --test tests/research-dashboard.test.cjs tests/odds-diagnostic-history.test.cjs
```
