# Step 76.0C — Historical evidence and player projections

This offline research pipeline uses three ES module exports:

```js
const adapted = adaptHistoricalEvidence({ evidence, cutoff, athleteId, teamId, season, phase });
const profile = buildPlayerStatisticalFeatures(adapted.featureInput);
const projection = projectPlayerMarkets(profile);
```

The existing app does not load these modules.

## Evidence contract

Pass records for a single athlete. Use exact string IDs and UTC epoch milliseconds. The optional scope team restricts the history to that team. The season ending year defines the season-to-date summary. Recent windows can cross seasons within the selected phase. Supported phases are `regular`, `postseason`, `preseason` and `play-in`.

| Object | Fields |
| --- | --- |
| `event` | `id`, actual `startAt`, `season`, `phase`, two distinct `teamIds`, normalized `status`, optional exact `finalAt`, and optional `homeTeamId` or `neutral` |
| `result` | `eventId`, exact `athleteId` and `teamId`, its own normalized `status`, `participation` of `played` or `dnp`, and optional `stats` |
| `stats` | Existing ESPN-normalized fields `PTS`, `REB`, `AST`, `3PT`, `MIN`, and optional combined totals. The adapter copies the supported scalar values. The feature engine validates counts and minutes and recomputes combined totals. |
| `observation` | `kind: 'archived_snapshot'` and `observedAt` establish the strict path. Optional `availableAt` records separately verified availability of these same final values. Use `kind: 'retrospective_download'` for later game-log retrieval. |

The upstream caller must supply verified NBA evidence and authenticate the archive timestamp. An archived observation must bind the athlete and event to these exact statistical values, Final status and participation as observed at that time. The adapter verifies the structure, exact ID linkage, event team membership and chronology. It does not authenticate source files or turn a caller-supplied label into independent evidence. Existing `btParseGamelog` rows contain the normalized stats but cannot by themselves establish strict eligibility.

Strict evidence requires both statuses to be `final`, the start and archived observation to be strictly before cutoff, and any supplied final or availability timestamps to be consistent with start, observation and each other. A timestamped Final snapshot can establish that the game had completed even when the exact final time is unknown. The Step 76.0B field `completedAt` receives the actual archive observation time as a conservative availability bound. Actual final time, observation, and any separate availability time are retained in `strictProvenance`. The latter two timestamps refer to the supplied values, including their revision.

Final rows without qualifying point-in-time evidence are either reported as `retrospectiveOnly` or counted in the rejection breakdown. The retrospective output omits the feature engine's `completedAt` field. Late archival observations cannot replace earlier ones. Final snapshots with contradictory in-scope linkage, participation, timing or statistical contents are quarantined when the adapter can identify a conflict among admissible snapshots. Identical contents retain the earliest observation. Earlier incomplete or postponed snapshots never become played samples, and a later admissible Final snapshot can represent a rescheduled event using its verified actual start time. Explicit DNP reaches the feature engine's DNP counter and contributes no appearance. Invalid values reduce coverage and are counted. The adapter leaves unknown context missing.

The adapter returns schema version 1, the phase, `featureInput`, strict provenance, the separate retrospective rows, and rejection, duplication and conflict diagnostics. Keep these records with the resulting projection for a chronological audit.

## Frozen projection configuration

`minutes-rate-v1` uses the latest five appearances and the preceding up to fifteen. These samples are disjoint. Let `M` be the average of valid minutes in each window and `R` be total market production divided by total minutes using the same valid market/minutes pairs in each window.

- Expected minutes start at `0.65 × M_preceding + 0.35 × M_recent`. First clamp to 80–120% of the preceding average. Then clamp to 1–48 minutes. The absolute bound takes precedence when the two ranges do not overlap.
- Expected production per minute is `0.75 × R_preceding + 0.25 × R_recent`. The expected market count is expected minutes multiplied by this rate. Combined markets use paired minutes and joint same-game sums.
- Minutes and matched rates each require at least three recent observations, eight preceding observations, and 60% coverage of the available appearances in each window, rounded up. Each market reports its own readiness and specific abstention reasons. A verified zero is valid.
- The historical comparison baseline is the last-20 valid market mean with its sample count, sample variance and sample standard deviation. It includes valid outcomes whose minutes are missing. Historical dispersion is descriptive.

Weights are fixed before genuine outcome evaluation. The longer window gets most of the weight to temper small-sample variation. The short window has a larger influence on minutes than on rates to let playing time respond more quickly while shrinking production fluctuations. Coverage floors and clamps are conservative design choices awaiting evaluation.

The JSON projection returns schema and model versions, configuration, cutoff, athlete/team scope, season, event IDs, feature quality counts, playing-time inputs and eligibility per market. It assumes a version 1 feature profile from Step 76.0B. The profile alone cannot certify evidence provenance, so pair the projection with the adapter output in a strict evaluation.

## Synthetic example

With 15 preceding games averaging 20 minutes and five recent games averaging 30, the expected minutes are 23.5. If the PTS rate stays at 1 per minute and the joint PRA rate stays at 1.7 per minute, the projection excerpt is:

```json
{
  "modelVersion": "minutes-rate-v1",
  "minutes": { "expectedMinutes": 23.5 },
  "markets": {
    "PTS": { "expectedProductionPerMinute": 1, "projection": 23.5 },
    "PRA": { "expectedProductionPerMinute": 1.7, "projection": 39.95 }
  }
}
```

## Validation and Step 76.0D

Run `node --experimental-vm-modules --test tests/player-projection.test.mjs tests/player-statistical-features.test.mjs` on Node 22. Synthetic fixtures establish arithmetic and fail-closed eligibility only.

For Step 76.0D, predeclare the athlete/event population, target cutoffs, markets, outcome rules and reporting thresholds. Preserve each target's exact IDs, model configuration, adapter provenance, eligible event IDs, and raw normalized inputs as of the cutoff. Evaluate held-out chronological targets with independently verified final outcomes. Report eligibility, abstentions, missing outcomes, and selection bias. Compare numeric forecasts and historical means on paired observations using MAE and RMSE, with per-market sample counts and uncertainty that accounts for repeated players and correlated markets.

For the existing 12-game model and minutes-aware challenger, preserve the same target and line plus each model's own eligible training rows. Compare probability forecasts with Brier score and calibration only when the new model has an explicitly specified distribution, line and push policy. Keep those comparisons separate from point-projection errors. Any tuning must precede the final held-out evaluation.

The projection conditions on a played appearance and has no injury, availability, pace, or opponent adjustment. Changes in roles or teams, sparse archives, and correlated observations can affect performance. The output supplies point projections and historical dispersion. Probability estimates and predictive intervals are deferred.
