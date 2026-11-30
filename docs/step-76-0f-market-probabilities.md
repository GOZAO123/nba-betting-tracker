# Step 76.0F.1 — Experimental market probabilities

`estimateMarketProbabilities({ profile, lines, projection, target })` is an offline ES module export for PTS, REB, AST, 3PT, PR, PA, RA and PRA. The application does not load it.

## Contract

- Supply a version 1 profile from the published strict or retrospective feature entry point. The engine checks identity scope, chronological accepted events, cutoff, provenance shape, window membership, and numerical signals. It recomputes `minutes-rate-v1` from the profile. An optional supplied projection must match the recomputed output, including identity, season, cutoff, windows, provenance and configuration.
- Supply `lines` as a map from market to `{ value, kind }`, where `value` is a nonnegative integer or half point with a safe integer doubled value. `kind` is either `synthetic_research` or `observed_bookmaker`. The latter records the caller's claim about the observation. The engine acquires or verifies no bookmaker data. Optionally supply `target: { eventId, startAt }` with a distinct ID and UTC epoch-millisecond start after the cutoff. Optional target athlete, team scope and season must match the profile if supplied.
- To enable P0, give the feature builder the same numerical line so it emits last-20 line counts. A missing line causes three abstentions for that market. Missing counts cause P0 to abstain. Contradictory counts, incompatible supplied projections and malformed supported line data throw.
- The versioned JSON result contains the identity, cutoff, optional target, statistical evidence mode and times, configuration, per-market histories and point eligibility, and per-model versions, probabilities and abstention reasons. The profile contract and caller are responsible for source authenticity. Retrospective results carry `pointInTimeVerified: false`. Profiles built by the strict interface retain that evidence-mode label, with independent verification left undetermined. Combined markets use the feature engine's joint per-appearance totals.

## Frozen models

**P0 — Empirical geometric benchmark.** Use the last 20 admitted appearances before dropping missing market values. Require at least 12 valid values and 75% coverage of the available appearances in that window. Report raw counts and frequencies using the valid denominator, including pushes. For a category with count `c` and prior category mass `q`, report `(c + 4q)/(n + 4)`. Use a geometric count prior with mass `2^(-k-1)` at count `k ≥ 0`. It supplies four total pseudocounts across feasible categories. For line L the prior Over mass is `2^(-floor(L)-1)`. The prior Push mass is `2^(-L-1)` for integer L and zero otherwise. The remaining mass is Under, which is exactly zero at L = 0. One count prior across lines preserves the ordering of Over and Under probabilities.

**P1 — Rounded normal.** Let Z be normal with location equal to the eligible point projection and scale equal to the larger of 0.5 and the last-20 sample SD. Require that SD and at least two valid dispersion observations. The 0.5 floor is an experimental parameter. Define the count as `max(0, floor(Z + 0.5))`. The underlying normal location differs from the mean after rounding and folding negative counts into zero. That transformed mean is outside this output contract. Over is the upper tail at `floor(L) + 0.5`. For half-point L, Under is its complement and Push is zero. For positive integer L, Under is the lower tail at `L − 0.5`, and Push is the interval between the two half-unit boundaries. For zero L, Under is zero and Push is the entire mass below 0.5. The implementation uses the same Abramowitz–Stegun polynomial coefficients as the existing app CDF, in complementary form to preserve small tails, with normalization at the origin. For standardized bin widths at most `1e-4`, it estimates Push by midpoint integration and obtains the larger tail by subtraction to conserve mass. Tail figures are approximate and sufficiently small values can underflow. Historical SD is descriptive and has no validated predictive-uncertainty interpretation. [Abramowitz–Stegun formula reference](https://mc-stan.org/math/group__prob__dists_ga1640698cc903c2ccd9467c59a1ebd918.html)

**P2 — Poisson.** Use the eligible projection as rate `λ`, with mass `exp(-λ) λ^k/k!` for integer k ≥ 0. Start at `floor(λ)` with unit relative weight, recurse down by `k/λ` and up by `λ/(k+1)`, and normalize the three summed categories. Relative contributions below `1e-300` stop each tail walk after the first such term. The frozen implementation supports rates from 0 to 10,000 inclusive and abstains above that domain. Rate zero is a point mass at zero. Report historical variance-to-mean and mean-to-variance ratios where defined. Poisson equates conditional mean and variance. Evaluate the assumption separately by market, particularly 3PT. [NIST Poisson distribution](https://www.itl.nist.gov/div898/handbook/eda/section3/eda366j.htm)

Every eligible result has three probabilities in [0, 1] that sum to one within `1e-12`. Half-point Push and zero-line Under are exact zero. Numerical failure and other abstentions have null probabilities. Disagreement is the range across eligible models for each outcome and is null when fewer than two are eligible. It is descriptive, with no inferred confidence level.

## Synthetic example

Twenty synthetic appearances each score two points, with an eligible point projection of two and sample SD zero. The normal scale floor applies. Values are rounded for display.

| Supplied line | Model | Over | Under | Push |
| --- | --- | ---: | ---: | ---: |
| 2.5 | P0 | 0.020833 | 0.979167 | 0 |
| 2.5 | P1 | 0.158655 | 0.841345 | 0 |
| 2.5 | P2 | 0.323324 | 0.676676 | 0 |
| 2 | P0 | 0.020833 | 0.125000 | 0.854167 |
| 2 | P1 | 0.158655 | 0.158655 | 0.682689 |
| 2 | P2 | 0.323324 | 0.406006 | 0.270671 |

## Step 76.0F.2 evaluation

Freeze target identities, cutoffs, lines, evidence mode, market strata, outcome rules and model versions before scoring held-out results. Preserve DNPs, missing outcomes and abstentions in coverage denominators. Compare models on identical eligible rows, with the same line and outcome definition. Compare the production probability path only on the subset where it supports that exact line and outcome definition. Include line source separately to avoid pooling synthetic and observed lines.

Report binary Brier as `(pOver − observedOver)^2` for half-point lines and unscaled multiclass Brier as the sum of the three class squared errors for integer lines. Keep their summaries separate. For log scoring, preregister a numerical policy, for example report exact-zero realised-class predictions and their infinite loss explicitly, with a separately labeled finite sensitivity analysis using a fixed floor solely in the score calculation. Show per-market and per-mode reliability plots with bin counts, abstentions, and paired coverage. Account for repeated athletes, shared events and correlated markets before drawing conclusions. Synthetic fixtures establish arithmetic and fail-closed behavior only.

Run the new suite with `node --experimental-vm-modules --test tests/market-probabilities.test.mjs` on Node 22.
