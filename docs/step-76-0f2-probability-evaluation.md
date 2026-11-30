# Step 76.0F.2 — Chronological probability evaluation

`evaluateMarketProbabilities({ protocol, historyByAthlete, outcomes, archiveCoverage })` is a deterministic offline ES module export. It shares target validation, training admission, history coverage, and final outcome normalization with the point evaluator. Each run has one evidence mode. There is no application integration.

## Frozen protocol

Use the version 1 [chronological target contract](step-76-0d-chronological-evaluation.md), with `modelSet: 'probability-v1'`, `linePolicy: 'predeclared_supplied_v1'`, and the following exact `modelVersions`:

| ID | Version |
| --- | --- |
| P0 | `empirical-geometric-v1` |
| P1 | `rounded-normal-v1` |
| P2 | `poisson-mode-sum-v1` |
| B0 | `btNextForecast-original-line-v1` |
| B1 | `btMinutesAwareForecast-original-line-v1` |
| R0 | `uninformed-binary-v1` |

Retain dataset kind, phase, seasons, markets, explicit pre-start cutoffs, target period, verified-final-played outcome policy, and positive provisional floors `minPairs`, `minGroupPairs`, `minPlayers`, and `minTeams`. Freeze this protocol before inspecting the final outcomes.

Each entry in `protocol.lineObservations` has `observationId` (unique), `eventId`, `athleteId`, `market` and `line`. The latter is either null or an object with a nonnegative integer or half-point `value` whose doubled value is a safe integer, and a `kind` of `synthetic_research` or `observed_bookmaker`. The supplied-only policy generates no lines. A target/market without a declaration remains visible as a missing-line observation. Repeating the same athlete/event/market/value/kind/source/time combination is rejected. Multiple distinct observations remain separate.

Observed lines can retain `sourceId`, `originalLine`, `observedAt` in UTC epoch milliseconds, `availabilityRef`, and `sourceEventId`. Strict mode requires the source ID, observation strictly before cutoff, and a caller-supplied reference attesting availability of that exact line. Retrospective mode can score lines with missing provenance in a distinct stratum. Both modes reject known at-cutoff or late observations, mismatched source event IDs, and recognizable numeric originals that disagree with the normalized line. If supplied, all `derivedFromEventIds` must be admitted played training events. Explicit target-outcome derivation blocks the line. The caller must attest the provenance of any predeclared synthetic line and that its value was frozen before examining the held-out outcome. The evaluator preserves supplied records but cannot authenticate a reference or detect undisclosed leakage.

The outcome feed is processed after forecast generation. Only a separately supplied exact athlete, event, team, start, season, phase and verified Final played outcome can be scored. Combined outcomes come from the same game's valid components. DNP, missing stats, missing outcome, postponement, incomplete events, conflicts and identity mismatches stay visible. Training excludes the target and future records via the published chronology rules. Retrospective unknown revision timing and archive gaps remain explicit.

## Model compatibility

P0, P1 and P2 reuse the published probability engine, including its feature windows, distribution parameters and abstentions. B0 and B1 mirror the existing chronological research functions `btNextForecast` and `btMinutesAwareForecast`. They use the last 12 eligible market values with their original training-derived synthetic line `floor(median) + 0.5`. The protocol must independently supply that exact synthetic line for them to participate. B1 also requires finite minutes in (0, 60] in each of those 12 games. R0 produces 0.5 Over and 0.5 Under on eligible half-points. All three binary comparators abstain at integer lines. The separate `lrWindow` research path includes different clipping and supports supplied lines under its own contract. This framework adds no line-conditioned adaptation. A parity test runs B0 and B1 against the actual `index.html`.

## Scoring and reporting

- Binary Brier for a half-point line is `(pOver − I[Over])²`. Unscaled multiclass Brier for an integer line is `Σ (pClass − I[class])²` over Over, Under and Push. Do not compare the two scales.
- Exact log loss is `−ln(pRealized)`. Exact zero yields an explicit infinite status, with a null numeric score. Any infinite observation makes the aggregate exact mean infinite. The report retains the count and null mean. An exact score difference is null if either mean is absent or infinite. Separately report finite sensitivity loss `−ln(max(1e-12, pRealized))`. The floor affects this score only.
- Reliability uses ten fixed lower-inclusive, upper-exclusive decimal bins of width 0.1, with 1 included in the final bin. Each bin shows the count, mean predicted probability, observed frequency, and predicted minus observed frequency. Binary reliability uses Over. Integer reliability is class-specific. The provisional interpretable flag requires 20 observations. All bins remain visible. There is no fit or ECE.
- Reports are stratified by market, line type, line kind, and provenance status. Each pair uses the identical observations with both forecasts and an eligible realized outcome. Pair IDs, both scores and left-minus-right differences are included. Report observation counts and distinct game-athlete counts. Reporting floors use distinct game-athlete counts. Player- and team-balanced comparisons equally weight eligible group-average differences. Within each player or team, each paired observation contributes equally.
- Output is versioned JSON with the exact protocol, configurations, source evidence, archive coverage and gaps, frozen lines, forecasts, training IDs, outcomes, scores, abstentions, and paired summaries. Per stratum, forecast coverage divides forecasts by all observation rows, valid-line forecast coverage uses eligible line rows, and eligible-outcome coverage uses valid lines with eligible actuals. Repeated lines can increase observation counts and are correlated. No market-level scores are pooled across market, evidence mode, or binary/multiclass scale.

## Hand-checkable examples

A binary Over with probability 0.25 has Brier 0.5625 and exact log loss `−ln(0.25)`. For an integer-line Push forecast with (Over, Under, Push) = (0.2, 0.3, 0.5), multiclass Brier is 0.38 and exact log loss is `ln(2)`. A realized class with probability zero yields infinite exact log loss and finite sensitivity loss of about 27.631.

For two actual Overs, forecasts (0.51, 0.51) classify both directions correctly and average 0.2401 Brier. Forecasts (0.99, 0.49) classify one direction correctly and average 0.1301 Brier. These examples verify the calculation. They provide no evidence of genuine probability accuracy.

## Step 76.1A scope

Build an offline, deterministic research candidate-ranking contract using supplied, provenance-labeled lines and existing feature and forecast outputs. Surface coverage, abstentions and explicit experimental evidence status. Keep synthetic and observed candidates distinct. Require separately reviewed genuine evaluation and product decisions before presenting candidates as Daily Picks. Forecast errors on this synthetic suite cannot validate ranking weights, and repeated games, athletes, markets and lines limit inference.

Run `node --experimental-vm-modules --test tests/probability-evaluation.test.mjs` on Node 22.
