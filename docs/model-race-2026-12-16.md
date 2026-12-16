# Model race: tracking-only shadow boards (NBA-41, fixed 16 Dec 2026)

**Tracking only.** None of these boards is a pick or a recommendation. The official board stays on best-v2 (50% model / 50% bookmaker), unchanged, until the 24 Dec review (NBA-40). Any edge is unproven until tracking shows one.

## Contestants

All of them score the same frozen lines as the official board, so the race uses **no OddsPapi requests at all**. The inputs are the frozen boards, the box-score store and lines settled on earlier slate days.

| Board | Chance of the over |
| --- | --- |
| Bookmaker | The margin-free price. The yardstick: it is scored but never highlights. |
| Race 1 | best-v2 as it is: 50% model + 50% bookmaker. This *is* the official board. |
| Race 2 | best-v2 re-centred on 2026-27: model P(over) + a per-market shift, then 50/50. Shift = (overs won − model's P(over)) over every settled morning line of **earlier** slate days, divided by (n + 100), capped at ±10 points. With no earlier lines the shift is 0. |
| Race 3 | 20% model + 80% bookmaker. |
| Race 4 | Season-average baseline, then 50/50. The player's 2026-27 games **before** the game date (at least 5): rounded normal with his own mean and spread (spread at least 1), Poisson for 3PT. With fewer than 5 games it has no view. |
| Race 5 | The average of races 1–4 (those with a view). The agreement count, i.e. how many of races 1–4 would highlight each side, is tracked as a column only. It highlights only when the averaged chance clears the value bar, never by counting votes. |
| Shadow D | Scored next to them as a control (NBA-35). It does not vote. |

Every board highlights with the official rule: value of at least +3% against the price, at most one line per player, game and market, and never for a role change or an uncertain status.

## Counting

* **Prospective from the 17 Dec 2026 slate** (the first slate day after the merge). Only these days count toward choosing a winner.
* Earlier frozen days (8, 10 and 13–16 Dec) are replayed and labelled **retrospective**. They are shown for information and never count.
* Results are split by **bookmaker period** (Betano until 10 Dec; bwin.pt from 13 Dec, with PTS, REB, AST and 3PT only) and by **model version**. When the snapshots switch back to Betano (NBA-42), add a period in `odds/shadow-race.mjs`.
* No data reset: frozen boards are never changed.

## Judging

1. Mainly **prediction quality against the bookmaker's own price**, on every settled morning line where all contestants have a view: log loss (and its difference from the bookmaker, with a 95% interval clustered by player-game), ranking (AUC; 0.5 = coin flip) and calibration error (10 bins).
2. Profit second: the highlights table (won/lost, profit, value at close, overlap with the official board).
3. A winner still runs a few more weeks on fresh games before it can become the official board. Gaps between models will take several weeks to mean anything.

The models and the scoring were fixed before the race started. A change mid-race means a new board with its own start date.

## Where

`tracking/results.md` (section "Model race") and `tracking/results.json` (keys `race`, `raceLines`, `raceHighlightLines`) in nba-betting-data. The daily 08:00 check reports them. Code: `odds/shadow-race.mjs`, wired into `odds/track-results.mjs`. The official summary, Shadow D and the disagreement table were checked unchanged in a dry run on a copy of the real tracking data.
