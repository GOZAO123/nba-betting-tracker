# Over/under probabilities (8 December 2026, NBA-17)

## Question
Given the best point forecast (tuned M3 + absences + opponent), how should it become P(over a line)? And how reliable is that probability?

## Method
- **Forecasts:** the median fit (for normal and empirical) and the mean fit (for Poisson and negative binomial) of the best model, both fitted on 2023-24.
- **Methods compared:**
  - **poisson:** around the mean forecast. This is what `market-probabilities.mjs` (P2) does today.
  - **normal:** rounded normal around the median forecast, with variance = a × forecast (a fitted per market).
  - **negbin:** negative binomial around the mean forecast, with its size fitted per market by maximum likelihood.
  - **empirical:** how actual ÷ median forecast was spread in 2023-24, in 10 buckets by forecast size.
- **Lines:** synthetic half-point lines. The centre line is the half point nearest the median forecast, where a bookmaker's line usually sits, plus 1 and 2 steps either side. Steps: PTS, PR, PA 2; PRA 3; others 1. **No real bookmaker lines are used.**
- **Scored once** on 2024-25. Brier score on P(over), and calibration error: the average |predicted − observed| over 10 reliability bins, weighted by count.

## Results

Over/under probability study: fitted on 2023-24, scored on 2024-25. Synthetic half-point lines, no bookmaker lines.

Brier score over all lines (lower is better) and calibration error (average |predicted - observed| across reliability bins):

Market | poisson Brier | normal Brier | negbin Brier | empirical Brier | poisson calib. | normal calib. | negbin calib. | empirical calib.
--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---:
PTS | 0.2327 | 0.2175 | 0.2204 | 0.2171 | 0.109 | 0.014 | 0.031 | 0.009
REB | 0.2046 | 0.2029 | 0.2029 | 0.2028 | 0.041 | 0.015 | 0.013 | 0.009
AST | 0.1839 | 0.1834 | 0.1830 | 0.1834 | 0.030 | 0.020 | 0.015 | 0.010
3PT | 0.1522 | 0.1538 | 0.1518 | 0.1525 | 0.017 | 0.027 | 0.006 | 0.005
PR | 0.2405 | 0.2257 | 0.2285 | 0.2254 | 0.105 | 0.012 | 0.028 | 0.009
PA | 0.2364 | 0.2219 | 0.2248 | 0.2215 | 0.105 | 0.014 | 0.030 | 0.010
RA | 0.2257 | 0.2220 | 0.2227 | 0.2221 | 0.052 | 0.016 | 0.017 | 0.015
PRA | 0.2244 | 0.2088 | 0.2116 | 0.2083 | 0.115 | 0.013 | 0.029 | 0.011

At the centre line (nearest the forecast): average predicted P(over) vs how often it went over:

Market | Observed | poisson | normal | negbin | empirical
--- | ---: | ---: | ---: | ---: | ---:
PTS | 0.488 | 0.567 | 0.499 | 0.483 | 0.497
REB | 0.485 | 0.528 | 0.499 | 0.502 | 0.497
AST | 0.484 | 0.523 | 0.488 | 0.504 | 0.490
3PT | 0.427 | 0.461 | 0.449 | 0.444 | 0.425
PR | 0.492 | 0.567 | 0.499 | 0.490 | 0.498
PA | 0.490 | 0.564 | 0.499 | 0.491 | 0.498
RA | 0.479 | 0.530 | 0.499 | 0.499 | 0.498
PRA | 0.486 | 0.562 | 0.499 | 0.490 | 0.498


## What it says
1. **Poisson, used today, is badly overconfident.**
   - Real totals vary much more than Poisson assumes: about 3.5× the mean for points, 1.5× for rebounds and assists.
   - At the centre line it says about 56–57% over for PTS, PR, PA and PRA, but only 49% happened.
   - Used for betting it would systematically favour overs. Don't use P2 for decisions.
2. **Empirical is the most reliable.** It has the lowest calibration error in all 8 markets (about 1 percentage point), and the best or near-best Brier score. Negative binomial is marginally better on AST and 3PT Brier, but less well calibrated.
3. **At the centre line, every sound method says about 50%.** That's expected: a forecast can't beat a line set at its own value. **Any edge must come from a bookmaker line that sits away from our forecast.** Measuring that needs real Betano lines (M4).

## Decision
Use the **empirical** method for over/under probabilities, refitted on each new fit season. Negative binomial is the fallback where a smooth formula is needed.

Reproduce: `node history/probability-study.mjs --fit 2023-24 --test 2024-25` (about 75 seconds).
