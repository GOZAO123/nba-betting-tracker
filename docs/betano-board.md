# Betano daily board (NBA-18)

The board reads every open Betano PT NBA player line from one OddsPapi snapshot and gives each one a model probability, a value estimate and, for a few, a highlight.

## Inputs

- One odds snapshot: `/v4/odds-by-tournaments?tournamentIds=132&bookmaker=betano.pt` (1 request covers every NBA game).
- The markets catalogue from `/v4/markets`, reduced to about 250 full-game, half-point Over/Under player markets (PTS, REB, AST, 3PT, PR, PA, RA, PRA, overtime included).
- The local NBA.com box-score store (`data/history.sqlite`).

## How a line is scored

1. The Betano name ("Johnson, Jalen") is matched to an NBA.com player seen in the last two seasons. Ambiguous or unknown names are skipped and listed.
2. The tuned model (`best-v2`, fitted on 2025-26) forecasts the player's stat. Tonight's injury report is not read yet, so the variant fitted without absence information is used.
3. The model gives P(over) from its empirical error distribution.
4. That probability is blended 50/50 with Betano's margin-free probability. Betano knows tonight's news and the model does not, so the board meets the market halfway until tracked results show the model beats the closing line.
5. Expected value per 1 € staked: P × price − 1 for each side.

## Highlights

A line is highlighted only when all of these hold:

- expected value of at least +3%;
- it is the best line for that player, game and market (Betano lists alternative lines);
- the player's minutes are not changing sharply. When the minutes projection hits the model's ±20% cap (new starter, back from injury, demoted), the forecast lags and the player is listed as a role change instead.

Highlights are research candidates, not proven bets. Betano's margin on props is about 14% (about 57% needed to break even at 1.75), so many days will have no highlight at all.

## Checks done on 8 December 2026

- Out-of-sample check on 2026-27 games from 20 November (players averaging 20+ minutes, no role change): the median error is close to zero for every market, and predicted over-probabilities match observed rates within about 1–4 percentage points.
- With the model alone, the first real board (2 games, 235 open lines) highlighted 67 lines, almost all Unders. With the 50/50 blend, role-change filter and one line per market, it highlights 2.
- The model weight (`--model-weight`, default 0.5) should be revisited once closing-line value and results have been tracked for a few weeks.

## Running it

```
node odds/daily-board.mjs --latest --db data/history.sqlite
```

`--latest` takes the newest odds snapshot and catalogue in `data/raw/odds`. The board is written to `data/boards/` as Markdown and JSON.
