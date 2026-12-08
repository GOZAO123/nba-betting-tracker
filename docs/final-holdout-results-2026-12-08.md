# Final holdout check: results (8 December 2026)

Run once, following `final-holdout-protocol.md`, which was committed before the run (`feef6cc`). Fitted on 2024-25 and tested on the untouched 2025-26 regular season.

## Point forecasts

Model tuning study: chosen on 2024-25, judged on 2025-26. Not point-in-time verified.
M3 weights today: minutes 0.35, rate 0.25. Tuned minutes weight: 0.7.

Market | Tuned rate weight | MAE M3 | M3 tuned | Current best | Tuned + mean fit | Tuned + median fit
--- | ---: | ---: | ---: | ---: | ---: | ---:
PTS | 0.4 | 4.715 | 4.688 | 4.637 | 4.617 | 4.581
REB | 0.35 | 1.935 | 1.928 | 1.918 | 1.913 | 1.892
AST | 0.35 | 1.378 | 1.369 | 1.360 | 1.353 | 1.336
3PT | 0.35 | 0.907 | 0.904 | 0.919 | 0.917 | 0.885
PR | 0.35 | 5.703 | 5.665 | 5.590 | 5.561 | 5.525
PA | 0.4 | 5.220 | 5.180 | 5.110 | 5.081 | 5.051
RA | 0.35 | 2.679 | 2.662 | 2.638 | 2.624 | 2.603
PRA | 0.4 | 6.239 | 6.191 | 6.087 | 6.048 | 6.017

Paired changes on the test season [95% CI, clustered by player]. Negative = better:

Market | Tuned M3 vs M3 | Median fit vs mean fit | Median fit vs current best | Median fit vs M3
--- | --- | --- | --- | ---
PTS | -0.027 [-0.036, -0.018] | -0.036 [-0.047, -0.026] | -0.057 [-0.070, -0.043] | -0.134 [-0.157, -0.111]
REB | -0.007 [-0.010, -0.004] | -0.021 [-0.026, -0.016] | -0.026 [-0.032, -0.020] | -0.043 [-0.051, -0.035]
AST | -0.009 [-0.012, -0.007] | -0.017 [-0.021, -0.013] | -0.024 [-0.028, -0.020] | -0.042 [-0.048, -0.036]
3PT | -0.003 [-0.004, -0.002] | -0.032 [-0.036, -0.028] | -0.034 [-0.038, -0.029] | -0.022 [-0.026, -0.018]
PR | -0.038 [-0.049, -0.028] | -0.036 [-0.048, -0.024] | -0.065 [-0.081, -0.049] | -0.178 [-0.206, -0.149]
PA | -0.040 [-0.050, -0.030] | -0.031 [-0.041, -0.020] | -0.059 [-0.074, -0.045] | -0.169 [-0.198, -0.141]
RA | -0.017 [-0.022, -0.012] | -0.021 [-0.028, -0.015] | -0.035 [-0.043, -0.028] | -0.076 [-0.089, -0.064]
PRA | -0.048 [-0.061, -0.035] | -0.032 [-0.044, -0.019] | -0.071 [-0.089, -0.052] | -0.222 [-0.257, -0.188]

"Current best" = M3 + absences + opponent with the mean fit (context feature study).


## Over/under probabilities

Over/under probability study: fitted on 2024-25, scored on 2025-26. Synthetic half-point lines, no bookmaker lines.

Brier score over all lines (lower is better) and calibration error (average |predicted - observed| across reliability bins):

Market | poisson Brier | normal Brier | negbin Brier | empirical Brier | poisson calib. | normal calib. | negbin calib. | empirical calib.
--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:
PTS | 0.2315 | 0.2173 | 0.2206 | 0.2168 | 0.108 | 0.013 | 0.040 | 0.004
REB | 0.2035 | 0.2019 | 0.2019 | 0.2019 | 0.037 | 0.015 | 0.007 | 0.004
AST | 0.1829 | 0.1828 | 0.1824 | 0.1824 | 0.025 | 0.022 | 0.007 | 0.004
3PT | 0.1515 | 0.1524 | 0.1510 | 0.1514 | 0.019 | 0.026 | 0.007 | 0.008
PR | 0.2393 | 0.2253 | 0.2283 | 0.2249 | 0.104 | 0.009 | 0.037 | 0.004
PA | 0.2350 | 0.2217 | 0.2247 | 0.2211 | 0.103 | 0.012 | 0.039 | 0.004
RA | 0.2238 | 0.2206 | 0.2215 | 0.2206 | 0.048 | 0.011 | 0.016 | 0.006
PRA | 0.2239 | 0.2091 | 0.2121 | 0.2083 | 0.114 | 0.014 | 0.035 | 0.005

At the centre line (nearest the forecast): average predicted P(over) vs how often it went over:

Market | Observed | poisson | normal | negbin | empirical
--- | ---: | ---: | ---: | ---: | ---:
PTS | 0.499 | 0.573 | 0.499 | 0.479 | 0.497
REB | 0.500 | 0.536 | 0.499 | 0.506 | 0.499
AST | 0.492 | 0.514 | 0.489 | 0.496 | 0.490
3PT | 0.422 | 0.461 | 0.452 | 0.443 | 0.430
PR | 0.501 | 0.567 | 0.500 | 0.483 | 0.500
PA | 0.501 | 0.562 | 0.500 | 0.484 | 0.498
RA | 0.503 | 0.542 | 0.500 | 0.505 | 0.500
PRA | 0.505 | 0.565 | 0.500 | 0.486 | 0.500


## Verdict: passed
- **Forecasts:** the best model beats plain M3 in **every** market, 3PT included, clear of noise:

| PTS | REB | AST | 3PT | PR | PA | RA | PRA |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| −2.8% | −2.2% | −3.0% | −2.4% | −3.1% | −3.2% | −2.8% | −3.6% |

  These are almost the same as on the 2024-25 test season (−1.9% to −3.8%), so the gains weren't a fluke of one season.
- **Recency:** the tuned minutes weight came out at 0.70 when fitted on 2024-25 (0.60 when fitted on 2023-24). Recent form clearly matters more than M3's 0.35.
- **Probabilities:** empirical is off by **0.4–0.8 percentage points** in every market. Poisson, today's P2, is off by 2–11 and still overstates overs: for points, 57% predicted vs 50% observed at the centre line.
- **Edge:** at the line nearest the forecast, outcomes are a coin flip (~50%). Any value has to come from bookmaker lines that differ from our forecast, which is the next milestone (M4).

**Caveats:**
- This is retrospective: lineups are read from box scores (the absences feature), and box scores may include later corrections.
- No bookmaker lines were used. This shows better forecasts, **not** a betting edge.
