# Calibration check, 11 Dec 2026 (NBA-34)

**Question.** After 10 Dec the highlights won 42–45% while the board expected 60% (model alone 71%). Is the model overconfident this season?

**Answer, in short.**

1. **On its own, the model is well calibrated this season** (retrospective, point-in-time, 5,956 player-games of 2026-27). When it gives a side 65% or more, that side happened 75.1% of the time vs 75.4% predicted. This matches the out-of-sample check on 2025-26 (75.3% vs 75.2%).
2. **A small drift this season:** players go under the model's lines more often than it expects. Favoured overs happened 2.8 points less than predicted, favoured unders 2.4 points more. This was not there in 2025-26 (±0.5).
3. **The real problem is at Betano's lines (prospective tracking, 8 and 10 Dec).** Wherever the model disagrees with Betano, the result follows Betano, not the model, and the bigger the disagreement, the worse the model does:

| Model chance minus Betano's fair chance (board's side) | Lines | Player-games | Model said | Betano said | Happened | Return per 1u |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 0–10 pts | 723 | 130 | 55.1% | 50.5% | 51.2% | −11.1% |
| 10–20 pts | 240 | 86 | 64.4% | 50.7% | 50.0% | −14.0% |
| 20–30 pts | 41 | 17 | 74.1% | 50.1% | 36.6% | −33.8% |
| 30+ pts | 5 | 5 | 81.4% | 50.2% | 40.0% | −36.2% |

Highlights live in the 10+ rows. So the model is right *on average* at its own lines, but at the lines Betano actually offers, its disagreements with Betano carry no information so far. Betano's line already contains what the model knows, plus things it doesn't: injury and minutes news, lineup changes, matchup notes. This is adverse selection: the board picks exactly the cases where the model is missing something.

**Limits.** The tracking table is two nights (1,009 settled lines, 135 player-games) and strongly stacked on a few players, so its intervals are wide. The calibration study has no bookmaker lines: it scores the half-point line nearest each forecast and 1 and 2 steps either side. Absent teammates are taken from the box score (the board gets them from the injury report), which is slightly kinder to the model than reality.

## What this means (owner's decision, nothing changed yet)

- **No edge has shown up, and the evidence points against raising the model's weight.** If the pattern holds over more nights, the honest options are a lower model weight (fewer, smaller highlights) or a higher value bar for big disagreements.
- **The over drift** could be fixed by letting the model learn from 2026-27 games (a retrospective test first).
- Keep tracking. Recheck the disagreement table at the 2-week review (about 24 Dec).

## Calibration study output


## Baseline: a normal season, out of sample

Model fitted on 2024-25, scored on 2025-26 (every third game).
256,106 line checks from 6,739 player-games. Brier 0.2088 (base rate only: 0.2497), log loss 0.6043.

**Model gives its side 65% or more:** predicted 75.2%, happened 75.3% (+0.0 pts; 137,647 checks).

| Model's chance for its side | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| 50–55% | 44,066 | 52.0% | 51.7% | −0.3 pts |
| 55–60% | 25,713 | 58.0% | 58.9% | +0.9 pts |
| 60–65% | 48,680 | 62.5% | 62.6% | +0.1 pts |
| 65–70% | 36,555 | 67.4% | 67.2% | −0.2 pts |
| 70–75% | 40,888 | 72.4% | 72.8% | +0.4 pts |
| 75–80% | 28,961 | 77.0% | 76.8% | −0.2 pts |
| 80–100% | 31,243 | 86.5% | 86.4% | −0.0 pts |

| Favoured side | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| over | 121,002 | 66.7% | 66.3% | −0.4 pts |
| under | 135,104 | 67.5% | 68.0% | +0.5 pts |

| Favoured side, model 65%+ | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| over | 63,757 | 74.9% | 74.4% | −0.5 pts |
| under | 73,890 | 75.5% | 76.0% | +0.5 pts |

| Market | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| 3PT | 25,399 | 76.4% | 76.5% | +0.1 pts |
| AST | 29,757 | 72.0% | 72.0% | +0.0 pts |
| PA | 33,611 | 63.8% | 63.9% | +0.1 pts |
| PR | 33,664 | 63.0% | 62.8% | −0.2 pts |
| PRA | 33,609 | 67.1% | 67.1% | +0.1 pts |
| PTS | 33,444 | 65.0% | 65.1% | +0.1 pts |
| RA | 33,635 | 63.9% | 64.1% | +0.2 pts |
| REB | 32,987 | 68.5% | 68.6% | +0.1 pts |

| Minutes | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| role change | 38,955 | 68.3% | 67.2% | −1.1 pts |
| steady | 217,151 | 66.9% | 67.1% | +0.3 pts |

| Line vs forecast | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| +0 step | 53,912 | 53.8% | 53.4% | −0.4 pts |
| +1 step | 53,912 | 65.2% | 65.8% | +0.5 pts |
| +2 step | 53,912 | 76.3% | 77.1% | +0.8 pts |
| -1 step | 50,159 | 65.2% | 64.8% | −0.4 pts |
| -2 step | 44,211 | 76.5% | 76.1% | −0.3 pts |

## This season: the model the board uses

Model fitted on 2025-26, scored on 2026-27.
225,696 line checks from 5,956 player-games. Brier 0.2092 (base rate only: 0.2483), log loss 0.6051.

**Model gives its side 65% or more:** predicted 75.4%, happened 75.1% (−0.2 pts; 121,342 checks).

| Model's chance for its side | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| 50–55% | 37,702 | 51.9% | 52.1% | +0.2 pts |
| 55–60% | 21,726 | 58.0% | 58.3% | +0.3 pts |
| 60–65% | 44,926 | 62.5% | 62.6% | +0.1 pts |
| 65–70% | 30,419 | 67.4% | 67.1% | −0.3 pts |
| 70–75% | 37,787 | 72.4% | 72.5% | +0.1 pts |
| 75–80% | 27,068 | 77.3% | 76.8% | −0.5 pts |
| 80–100% | 26,068 | 86.9% | 86.6% | −0.4 pts |

| Favoured side | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| over | 107,343 | 66.5% | 63.8% | −2.8 pts |
| under | 118,353 | 67.9% | 70.3% | +2.4 pts |

| Favoured side, model 65%+ | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| over | 55,488 | 74.9% | 72.3% | −2.7 pts |
| under | 65,854 | 75.8% | 77.6% | +1.8 pts |

| Market | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| 3PT | 22,152 | 76.5% | 76.2% | −0.3 pts |
| AST | 26,062 | 71.9% | 72.0% | +0.1 pts |
| PA | 29,708 | 64.1% | 63.6% | −0.5 pts |
| PR | 29,765 | 63.1% | 63.0% | −0.2 pts |
| PRA | 29,728 | 67.2% | 67.1% | −0.2 pts |
| PTS | 29,564 | 65.2% | 65.0% | −0.2 pts |
| RA | 29,718 | 64.2% | 64.4% | +0.2 pts |
| REB | 28,999 | 68.6% | 69.1% | +0.5 pts |

| Minutes | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| role change | 33,830 | 68.2% | 66.7% | −1.5 pts |
| steady | 191,866 | 67.1% | 67.3% | +0.2 pts |

| Line vs forecast | Checks | Predicted | Happened | Gap |
| --- | ---: | ---: | ---: | ---: |
| +0 step | 47,648 | 54.0% | 54.0% | +0.0 pts |
| +1 step | 47,648 | 65.5% | 68.1% | +2.6 pts |
| +2 step | 47,648 | 76.7% | 78.7% | +2.0 pts |
| -1 step | 44,157 | 65.2% | 62.2% | −3.0 pts |
| -2 step | 38,595 | 76.5% | 73.9% | −2.6 pts |

| Month | Checks | Brier | Model 65%+: predicted | happened |
| --- | ---: | ---: | ---: | ---: |
| 2026-10 | 58,547 | 0.2117 | 75.4% | 74.4% |
| 2026-11 | 133,511 | 0.2088 | 75.4% | 75.3% |
| 2026-12 | 33,638 | 0.2064 | 75.4% | 76.0% |

How to read: a well-calibrated model has "Happened" close to "Predicted" in every band. A negative gap that grows with the predicted chance means overconfidence: the model's strong opinions come true less often than it says. Line checks from the same player-game are correlated, so the effective sample is closer to the player-game count.
