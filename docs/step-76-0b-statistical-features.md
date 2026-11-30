# Step 76.0B — Player statistical feature engine

`buildPlayerStatisticalFeatures(options)` is an offline ES module export for Node 22 and standard browser modules. The existing app has no call site for this milestone.

## Input and verification

- `appearances` contains ESPN-style normalized records using the existing `{ id, date, stats }` shape. Pass an explicit `cutoff` as UTC epoch milliseconds, the exact string `athleteId`, and the selected NBA `season` as its integer ending year. Optional `teamId` limits the entire profile to strict matches with one team. Omit it for an athlete's history across trades.
- Each record must include an event `id`, event start `date` in UTC epoch milliseconds, exact `athleteId`, `completed: true`, `completedAt` in UTC epoch milliseconds, and explicit boolean `played`. The start and completion evidence must both precede the cutoff. The upstream adapter must verify the athlete's unique identity, event linkage, game Final status, actual participation or explicit DNP, and that the supplied stats were available by the stated `completedAt`. Use the later verified availability time if it follows the actual final whistle. A current snapshot with unverifiable historical availability cannot establish point-in-time eligibility. The current `btParseGamelog` result alone lacks these guarantees.
- Optional per-record `season`, `teamId`, `opponentId`, and `venue` (`home`, `away`, `neutral`) must come from verified upstream metadata. IDs are case-sensitive strings of letters, digits, underscores or hyphens, beginning with a letter or digit. The caller must pass the intended NBA competition phase consistently (for example, regular season only). The calendar and competition phase are not inferred.
- `stats` uses numeric `PTS`, `REB`, `AST`, `3PT`, and fractional `MIN`, as in the parsed ESPN shape. Counts must be nonnegative safe integers. Valid minutes range from one second to 60 minutes inclusive, a conservative boundary also used at the upper end by the current role diagnostics. Parsed counts of zero are valid. Missing or invalid values are represented as missing, and invalid supplied values have separate counters. Combined markets always use recomputed same-game sums and require every component. Any supplied combined totals are ignored.
- Optional `lines` maps supported markets to nonnegative whole or half-point numbers. Invalid top-level options throw a `TypeError`. Invalid rows are counted and skipped. Among individually eligible records, normalized duplicates collapse and conflicting copies quarantine the entire event ID. A played/DNP contradiction between eligible rows is a conflict. The caller must flag or withhold source conflicts involving records whose chronology or identity cannot be verified.

## Output and formulas

Schema version 1 includes the cutoff, identity scope, chronological accepted event metadata, windows, descriptive trends, context splits, and data-quality counts. Last 5/10/20 use appearance membership before any market or minutes filtering and may cross seasons. Season to date requires exact per-row season and covers only available records. A market marked `complete` has a value for every appearance and meets the requested count where a count exists. Season coverage remains `available_only` regardless of market completeness. Venue and opponent splits use eligible season-to-date records with known context.

- Mean is the sum divided by valid count. Median is the middle sorted value or the average of the middle pair. Sample variance is the sum of squared deviations from the mean divided by n − 1. Sample standard deviation is its square root. Coefficient of variation is sample standard deviation divided by a positive mean. Undefined statistics use `null`.
- Rates use total production divided by total minutes over the same valid pairs, then multiply by 36 for per-36 rates. Minutes summaries use all valid minutes in the window. An empty total is zero and an undefined rate is `null`.
- Trends compare the last five appearances with the preceding up to fifteen appearances. The profile includes each side's sample size and the recent value minus the baseline value. A missing side yields a null delta. These are descriptive observations about playing time and production.
- Over, under and push frequencies divide each count by the full valid sample, including pushes as a separate outcome. They describe the observed sample. Opponent and venue groups can be small, and game logs can underrepresent missing appearances or earlier seasons. The module has no inputs for injuries, usage, efficiency, pace or rest.

## Synthetic example

With three prior appearances scoring 10, 20 and 30 points in 20, 30 and 40 minutes, and a points line of 20, selected output fields are:

```json
{
  "schemaVersion": 1,
  "identity": { "athleteId": "synthetic-player", "teamId": null },
  "seasonHistoryCoverage": "available_only",
  "windows": {
    "last5": {
      "requestedSampleSize": 5,
      "appearanceCount": 3,
      "markets": {
        "PTS": {
          "validSampleSize": 3,
          "completeness": "partial",
          "mean": 20,
          "median": 20,
          "sampleVariance": 100,
          "sampleStandardDeviation": 10,
          "productionRate": { "sampleSize": 3, "totalMatchingMinutes": 90, "totalProduction": 60 },
          "lineAnalysis": {
            "line": 20, "over": 1, "under": 1, "push": 1, "validSampleSize": 3,
            "historicalFrequencies": { "over": 0.3333333333333333, "under": 0.3333333333333333, "push": 0.3333333333333333 }
          }
        }
      }
    }
  }
}
```

## Validation and Step 76.0C

Run `node --experimental-vm-modules --test tests/player-statistical-features.test.mjs` with Node 22. For Step 76.0C, build an offline adapter from verified source records, compare profiles against reviewed fixtures, and evaluate a separate projection candidate with chronological holdouts and explicit coverage thresholds. A future Daily Picks engine can use the versioned profile to explain its input samples and their limitations after the projection has been evaluated.
