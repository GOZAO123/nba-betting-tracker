# Context features: rest, opponent, pace, venue (8 December 2026, NBA-16 step 2)

## Method
- **Starting point:** M3 + teammate absences (see `absence-study-2026-12-08.md`).
- **Order:** groups are added one at a time: rest → opponent → pace → venue. Each step includes the earlier ones.
- **Fit and test:** fitted on 2023-24 and tested on 2024-25, against the previous step on the same player-games, with 95% intervals clustered by player. 2025-26 stays held out.
- Every group uses only the same season's earlier games:

| Group | What it measures |
| --- | --- |
| Rest | back-to-back (1 day since the last game), 3+ days of rest, the opponent's back-to-back |
| Opponent | what the opponent has allowed per game in each stat so far this season, ÷ the league average per team-game (needs 5+ earlier games, else 1) |
| Pace | both teams' estimated possessions per game so far, averaged, ÷ the league average |
| Venue | home or away (neutral as the baseline) |

Each term is multiplied by M3's forecast, so effects are proportional.

## Results

Context feature study: fit on 2023-24, tested on 2024-25. Not point-in-time verified.

MAE on the test season after each step (each step includes all earlier ones):

Market | M3 | +absences | +rest | +opponent | +pace | +venue
--- | ---: | ---: | ---: | ---: | ---: | ---:
PTS | 4.761 | 4.692 | 4.693 | 4.687 | 4.687 | 4.688
REB | 1.974 | 1.962 | 1.962 | 1.961 | 1.961 | 1.962
AST | 1.383 | 1.377 | 1.377 | 1.373 | 1.373 | 1.373
3PT | 0.916 | 0.930 | 0.930 | 0.929 | 0.929 | 0.929
PR | 5.770 | 5.665 | 5.666 | 5.658 | 5.658 | 5.659
PA | 5.261 | 5.161 | 5.162 | 5.151 | 5.152 | 5.152
RA | 2.725 | 2.693 | 2.693 | 2.689 | 2.689 | 2.690
PRA | 6.302 | 6.167 | 6.168 | 6.155 | 6.156 | 6.157

Change from the previous step [95% CI, clustered by player]. Negative = the new group helps:

Market | absences vs M3 | rest vs previous | opponent vs previous | pace vs previous | venue vs previous
--- | --- | --- | --- | --- | ---
PTS | -0.069 [-0.087, -0.051] | +0.001 [-0.000, 0.002] | -0.006 [-0.011, -0.001] | +0.000 [-0.000, 0.001] | +0.001 [-0.001, 0.002]
REB | -0.012 [-0.018, -0.005] | -0.000 [-0.001, 0.001] | -0.001 [-0.003, 0.000] | +0.000 [-0.001, 0.001] | +0.000 [-0.000, 0.001]
AST | -0.006 [-0.010, -0.001] | -0.000 [-0.001, 0.000] | -0.004 [-0.006, -0.002] | -0.000 [-0.000, 0.000] | +0.000 [-0.001, 0.001]
3PT | +0.014 [0.009, 0.019] | +0.000 [-0.000, 0.000] | -0.000 [-0.001, 0.000] | +0.000 [-0.000, 0.000] | -0.000 [-0.000, 0.000]
PR | -0.104 [-0.129, -0.080] | +0.001 [-0.001, 0.002] | -0.008 [-0.013, -0.003] | +0.000 [-0.002, 0.002] | +0.001 [-0.001, 0.003]
PA | -0.100 [-0.122, -0.077] | +0.000 [-0.001, 0.002] | -0.010 [-0.017, -0.004] | +0.000 [-0.001, 0.002] | +0.001 [-0.001, 0.002]
RA | -0.032 [-0.042, -0.022] | -0.001 [-0.002, 0.000] | -0.004 [-0.007, -0.001] | +0.000 [-0.001, 0.001] | +0.000 [-0.001, 0.002]
PRA | -0.135 [-0.163, -0.107] | +0.001 [-0.001, 0.003] | -0.013 [-0.020, -0.007] | +0.001 [-0.001, 0.003] | +0.001 [-0.001, 0.004]

Chosen model: M3 + absences + opponent:

Market | MAE M3 | MAE chosen | Chosen vs M3 [95% CI] | Relative | Chosen vs absences only [95% CI]
--- | ---: | ---: | --- | ---: | ---
PTS | 4.761 | 4.686 | -0.075 [-0.094, -0.057] | -1.6% | -0.006 [-0.011, -0.001]
REB | 1.974 | 1.961 | -0.013 [-0.020, -0.007] | -0.7% | -0.001 [-0.003, 0.000]
AST | 1.383 | 1.373 | -0.010 [-0.015, -0.005] | -0.7% | -0.004 [-0.006, -0.002]
3PT | 0.916 | 0.929 | +0.014 [0.008, 0.019] | 1.5% | -0.000 [-0.001, 0.000]
PR | 5.770 | 5.657 | -0.112 [-0.137, -0.087] | -1.9% | -0.008 [-0.013, -0.003]
PA | 5.261 | 5.151 | -0.110 [-0.134, -0.086] | -2.1% | -0.010 [-0.017, -0.004]
RA | 2.725 | 2.690 | -0.036 [-0.046, -0.025] | -1.3% | -0.003 [-0.006, -0.000]
PRA | 6.302 | 6.154 | -0.148 [-0.178, -0.119] | -2.4% | -0.013 [-0.020, -0.007]

## What it says
1. **Opponent defence helps a little, on top of absences.** It's 0.1–0.2% of the error and clear of noise for PTS, AST and the combined markets. A team that allows 10% more of a stat than average lifts a player's expected output by about 6–8%.
2. **Rest, pace and venue don't help out of sample.** Their fitted effects have the expected signs: about −2% on a back-to-back, +1% when the opponent is on one, −2% away from home. But they're too small to beat the noise. They were dropped.
3. **Chosen model: M3 + absences + opponent.** About 1.6% less error than M3 on points and 1.9–2.4% on the combined markets.
4. **Threes:** every correction makes 3PT worse, so 3PT stays on plain M3.

## Next
- Fit for the median miss instead of the average, since that's what MAE rewards.
- Fit the M3 blend weights on history (NBA-15).
- Better over/under probabilities (NBA-17).
- After that, compare against real Betano lines (M4).

Reproduce: `node history/feature-study.mjs --fit 2023-24 --test 2024-25` (about 1 minute).
