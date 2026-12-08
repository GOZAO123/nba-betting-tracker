# Teammate absences (8 December 2026, NBA-16 step 1)

## Question

When a team's usual rotation players are out, do their teammates produce more than M3 expects? And can we use that?

## Method

- **Rotation:** players who averaged 15+ minutes over the team's previous 10 games in the same season, counting games they missed as 0 minutes.
- **Absent:** a rotation player who isn't in the game's box score, or played 0 minutes. For each teammate we add up what the absent players usually produce: points, rebounds, assists, threes and minutes.
- **Returning:** a player back in the box score who isn't in the recent rotation but has averaged 24+ minutes this season. This catches players back from injury.
- **Fit:** on 2023-24 only. Per market, a least-squares correction to M3's miss using missing production, missing minutes, missing production × the player's own minutes, returning production, and M3's forecast.
- **Test:** on 2024-25, against M3 on the same player-games, with 95% intervals clustered by player. 2025-26 stays held out.
- **Bias-only comparison:** we also fit a correction using M3's forecast alone, so a gain can't just be rescaling.

**Assumption: lineups are known.** Absences are read from the game's own box score. In live use this information comes from the pre-game injury report. Late scratches would be known here slightly earlier than in reality. Rotation and averages use only earlier games.

## Results (test season 2024-25)

Teammate-absence study: fit on 2023-24, tested on 2024-25. Not point-in-time verified; absences taken from the game's box score.
62% of test player-games had at least one usual rotation teammate missing.

Market | Test n | MAE M3 | M3+bias | M3+absences | Absences vs bias [95% CI] | Big absences n | Big: absences vs bias [95% CI]
--- | ---: | ---: | ---: | ---: | --- | ---: | ---
PTS | 24735 | 4.761 | 4.789 | 4.692 | -0.098 [-0.115, -0.081] | 12653 | -0.057 [-0.084, -0.031]
REB | 24735 | 1.974 | 1.982 | 1.962 | -0.020 [-0.025, -0.014] | 12653 | +0.004 [-0.005, 0.013]
AST | 24735 | 1.383 | 1.395 | 1.377 | -0.018 [-0.022, -0.014] | 12653 | +0.006 [-0.001, 0.012]
3PT | 24735 | 0.916 | 0.934 | 0.930 | -0.005 [-0.007, -0.003] | 12653 | +0.011 [0.007, 0.015]
PR | 24735 | 5.770 | 5.802 | 5.665 | -0.137 [-0.160, -0.114] | 12653 | -0.091 [-0.126, -0.056]
PA | 24735 | 5.261 | 5.293 | 5.161 | -0.132 [-0.153, -0.111] | 12653 | -0.085 [-0.118, -0.052]
RA | 24735 | 2.725 | 2.740 | 2.693 | -0.047 [-0.057, -0.037] | 12653 | -0.012 [-0.027, 0.002]
PRA | 24735 | 6.302 | 6.340 | 6.167 | -0.173 [-0.200, -0.146] | 12653 | -0.123 [-0.164, -0.083]

"Big absences": teammates usually playing 25+ minutes in total were out.
Negative = the absence terms reduce the error beyond a plain scale correction.

**M3 + absences vs plain M3** (same player-games, 95% interval clustered over 516 players):

| Market | Change in MAE | Relative |
| --- | --- | ---: |
| PTS | -0.069 [-0.087, -0.051] | -1.5% |
| REB | -0.012 [-0.018, -0.005] | -0.6% |
| AST | -0.006 [-0.010, -0.001] | -0.4% |
| 3PT | +0.014 [+0.009, +0.019] | +1.5% (worse) |
| PR | -0.104 [-0.129, -0.080] | -1.8% |
| PA | -0.100 [-0.122, -0.077] | -1.9% |
| RA | -0.032 [-0.042, -0.022] | -1.2% |
| PRA | -0.135 [-0.163, -0.107] | -2.1% |

## What it says

1. **This is the first real gain.** It cuts 1.5–2.1% of the error on points and the combined markets, about ten times more than any difference between the existing box-score models (NBA-14).
2. **The fitted effects make basketball sense.**
   - A teammate gains about 0.04–0.05 of each missing point, rebound or assist, and more if he already plays big minutes.
   - A returning regular takes about the same back.
   - High forecasts are pulled slightly toward the mean.
3. **A scale correction alone makes things worse.** The whole gain comes from the absence information.
4. **Threes get worse.** Don't use the correction for 3PT. Rebounds and assists gain little.
5. **62% of player-games** have at least one usual rotation teammate missing, so the feature matters on most nights.

## Limits and next steps

- The correction targets the average miss, but MAE rewards getting the middle (median) miss right. A median fit may do better.
- For live use, absences must come from the injury report before tip-off. ESPN's free injury data is the obvious source.
- Next features, judged the same way: opponent, rest and back-to-backs, pace.
- None of this involves bookmaker lines. A 2% better point forecast isn't yet an edge.

Reproduce: `node history/absence-study.mjs --fit 2023-24 --test 2024-25` (about 1 minute).
