# Model tuning: M3 weights and median fit (8 December 2026, NBA-15)

## Method
- **M3 weights.** M3 blends recent form (last 5 games) into the longer-term level (the preceding 15). Today the weights are hand-picked: 0.35 for minutes and 0.25 for the per-minute rate.
  - A grid search (0, 0.05, … 1) on 2023-24 chose one minutes weight shared by all markets and a rate weight per market.
  - The ±20% minutes clamps were kept.
  - The tuning reproduces today's M3 exactly (difference < 1e-9) before changing anything.
- **Correction fit.** The absences + opponent correction was refitted on top of the tuned M3 in two ways:
  - least squares, which aims at the average miss (as before);
  - least absolute deviations, which aims at the median miss. That's what MAE rewards, and it's where an over/under line sits.
- **Judged once** on 2024-25, with 95% intervals clustered by player. 2025-26 stays held out.

## Results

Model tuning study: chosen on 2023-24, judged on 2024-25. Not point-in-time verified.
M3 weights today: minutes 0.35, rate 0.25. Tuned minutes weight: 0.6.

Market | Tuned rate weight | MAE M3 | M3 tuned | Current best | Tuned + mean fit | Tuned + median fit
--- | ---: | ---: | ---: | ---: | ---: | ---:
PTS | 0.4 | 4.761 | 4.740 | 4.686 | 4.670 | 4.620
REB | 0.3 | 1.974 | 1.965 | 1.961 | 1.953 | 1.929
AST | 0.35 | 1.383 | 1.377 | 1.373 | 1.367 | 1.342
3PT | 0.35 | 0.916 | 0.914 | 0.929 | 0.928 | 0.898
PR | 0.35 | 5.770 | 5.737 | 5.657 | 5.632 | 5.581
PA | 0.4 | 5.261 | 5.232 | 5.151 | 5.128 | 5.078
RA | 0.35 | 2.725 | 2.709 | 2.690 | 2.675 | 2.648
PRA | 0.4 | 6.302 | 6.257 | 6.154 | 6.121 | 6.065

Paired changes on the test season [95% CI, clustered by player]. Negative = better:

Market | Tuned M3 vs M3 | Median fit vs mean fit | Median fit vs current best | Median fit vs M3
--- | --- | --- | --- | ---
PTS | -0.022 [-0.030, -0.014] | -0.050 [-0.060, -0.040] | -0.065 [-0.078, -0.053] | -0.141 [-0.161, -0.121]
REB | -0.009 [-0.012, -0.007] | -0.024 [-0.028, -0.020] | -0.032 [-0.037, -0.027] | -0.045 [-0.052, -0.039]
AST | -0.006 [-0.008, -0.004] | -0.025 [-0.029, -0.021] | -0.031 [-0.035, -0.027] | -0.041 [-0.046, -0.036]
3PT | -0.002 [-0.003, -0.001] | -0.030 [-0.035, -0.025] | -0.031 [-0.036, -0.026] | -0.017 [-0.021, -0.014]
PR | -0.033 [-0.042, -0.024] | -0.051 [-0.064, -0.039] | -0.076 [-0.091, -0.061] | -0.189 [-0.215, -0.162]
PA | -0.029 [-0.038, -0.020] | -0.050 [-0.061, -0.039] | -0.073 [-0.087, -0.059] | -0.183 [-0.208, -0.158]
RA | -0.016 [-0.020, -0.012] | -0.026 [-0.032, -0.021] | -0.042 [-0.048, -0.035] | -0.077 [-0.088, -0.067]
PRA | -0.045 [-0.056, -0.033] | -0.055 [-0.069, -0.042] | -0.088 [-0.105, -0.071] | -0.237 [-0.268, -0.205]

"Current best" = M3 + absences + opponent with the mean fit (context feature study).

## What it says
1. **Recent form deserves more weight than M3 gives it.**
   - The minutes weight goes from 0.35 to 0.60, and the rate weight from 0.25 to 0.30–0.40.
   - Tuned M3 alone beats M3 by 0.4–0.7%, clear of noise in every market.
2. **Fitting the median is the bigger step.** Box-score stats are skewed (occasional big games), so the typical game sits below the average. The median fit beats the mean fit by 1–3% in every market.
3. **New best model: tuned M3 + absences + opponent, median fit.** Against M3:

| Market | PTS | REB | AST | 3PT | PR | PA | RA | PRA |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Change in MAE | −3.0% | −2.3% | −3.0% | −1.9% | −3.3% | −3.5% | −2.8% | −3.8% |

   Threes now improve too (before, every correction made them worse).

## Not changed
- The live app and `player-projection.mjs` still use the old weights. The new model exists only in these studies.
- Wiring it into the app is a separate step, together with the two-button workflow (M5), and needs the owner's OK.

## Next
Over/under probabilities (NBA-17): turn this median forecast into a calibrated P(over line). Then real Betano lines (M4).

Reproduce: `node history/tuning-study.mjs --fit 2023-24 --test 2024-25` (about 80 seconds).
