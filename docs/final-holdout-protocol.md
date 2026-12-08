# Final holdout check: protocol (written before running, 8 December 2026)

2025-26 is the newest stored regular season. No model choice has looked at it. It's used **once**, to check that the choices made on 2023-24 (fit) and 2024-25 (test) still hold on unseen data.

## Fixed in advance
- **Recipe, unchanged:**
  - M3 with grid-searched recent-form weights: one minutes weight, a rate weight per market.
  - Plus the teammate-absences + opponent correction, fitted for the median miss.
  - Over/under probabilities from the empirical method.
- **Fitting:** done exactly as in the studies, on the one season before the test season. So: **fit on 2024-25, test on 2025-26.** No feature, method or setting is changed after seeing the result.
- **Comparisons on 2025-26:**
  - Point forecasts: MAE of the best model vs plain M3, with 95% intervals clustered by player.
  - Probabilities: Brier score and calibration error of empirical vs Poisson (today's P2), at the same synthetic half-point lines.
- **Success means:** the best model beats M3 in every market except possibly 3PT, and empirical is better calibrated than Poisson. Anything else is reported as found.

## Commands (run once)
```
node history/tuning-study.mjs --fit 2024-25 --test 2025-26 --final-test
node history/probability-study.mjs --fit 2024-25 --test 2025-26 --final-test
```
