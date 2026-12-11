# Pre-game spread and total vs the model's misses, 11 Dec 2026 (NBA-37)

**Result: the game's spread and total don't improve the model's chances.** Walk-forward from 10 Nov (each week learned only from earlier games), Brier: no correction 0.2079, spread and total terms only 0.2083, full fit 0.2092. Lower is better, so none of them helps.

- **Spread (how one-sided):** no clear pattern in minutes or stats for starters or bench.
- **Total:** a visible pattern. In games expected to be high scoring (230+), players fell 1–1.6 PRA short of the forecast; in low ones (under 222), slightly above. But a correction built on it doesn't score better on games it hasn't seen, so it isn't worth adding now.

**What this points to instead.** These past-game tests give the model the absences from the box score: it knows who actually sat out. With that it is well calibrated (NBA-34, NBA-36). The real board decides at 11:00 with the injury report available then. So the gap at Betano's lines is most likely news after 11:00: late scratches, returns with a minutes limit (Evan Mobley was listed out at 11:00 on 10 Dec, played, and all 6 closing-board overs on him lost), and rotation changes.

**Can't be measured yet:** the frozen boards keep only the injury report's counts, not the names, and the 8 Dec board has none. Next step: save each snapshot's injury report in the data repo.

## Run

Retrospective, point-in-time. 225,696 of 225,696 line checks joined to a pre-game line (5,956 player-games). Generated 2026-12-11T11:54:46.359Z.

## Actual minus forecast, by how one-sided the game was expected to be (|spread|)

| |spread| | Heavy (30+ min): n | minutes | PTS | PRA | Others: n | minutes | PTS | PRA |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 0–3 | 383 | −0.93 | −0.25 | −0.91 | 978 | −0.78 | −0.14 | −0.45 |
| 3–6 | 520 | +0.09 | +0.40 | +0.14 | 1347 | −0.72 | −0.10 | −0.33 |
| 6–10 | 480 | −0.23 | +0.29 | −0.06 | 1213 | −0.79 | −0.05 | −0.16 |
| 10+ | 282 | −0.67 | +0.47 | +0.47 | 753 | −0.75 | −0.32 | −0.64 |

## Actual minus forecast, by the pre-game total

| Total | Heavy: n | minutes | PTS | PRA | Others: n | minutes | PTS | PRA |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| under 222 | 491 | +0.42 | +0.91 | +0.69 | 1147 | −0.17 | +0.42 | +0.29 |
| 222–230 | 637 | −0.20 | +0.38 | +0.26 | 1704 | −0.56 | −0.02 | −0.27 |
| 230–238 | 434 | −1.11 | −0.53 | −1.16 | 1136 | −1.38 | −0.66 | −0.96 |
| 238+ | 103 | −2.01 | −0.73 | −1.64 | 304 | −1.75 | −0.88 | −1.18 |

## Walk-forward from 2026-11-10: does a correction using the line help?

| Method | Checks | Brier | Favoured over: pred / happened | Favoured under: pred / happened | Heavy: Brier | Others: Brier |
| --- | ---: | ---: | --- | --- | ---: | ---: |
| none | 126,217 | 0.2079 | 66.6% / 66.0% | 67.9% / 68.9% | 0.2123 | 0.2061 |
| level | 126,217 | 0.2090 | 67.5% / 65.9% | 67.0% / 68.4% | 0.2137 | 0.2069 |
| lines | 126,217 | 0.2092 | 67.5% / 65.1% | 67.0% / 69.4% | 0.2133 | 0.2075 |
| slopes | 126,217 | 0.2083 | 66.9% / 65.3% | 67.8% / 69.4% | 0.2122 | 0.2066 |

Corrections fitted for the last week (from 2026-12-08): forecast × (1 + b0 + b1·(|spread|−6)/10 + b2·(total−228)/10 + b3·heavy·(|spread|−6)/10)

| Market | b0 | b1 spread | b2 total | b3 heavy × spread |
| --- | ---: | ---: | ---: | ---: |
| 3PT | +18.16% | −4.82% | −6.02% | +6.93% |
| AST | +10.34% | +5.85% | −3.51% | −5.32% |
| PA | −1.72% | −0.05% | −5.25% | +1.84% |
| PR | −1.28% | −1.51% | −4.23% | +3.26% |
| PRA | −1.93% | −0.83% | −4.20% | +2.47% |
| PTS | −0.61% | −0.94% | −6.11% | +2.50% |
| RA | +3.64% | +0.01% | −2.51% | +1.31% |
| REB | +8.36% | −2.67% | −1.27% | +3.47% |

Lower Brier is better. Brier differences of a few ten-thousandths are within noise for this sample.
