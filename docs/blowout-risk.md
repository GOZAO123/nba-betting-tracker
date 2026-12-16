# Blowout risk from the pre-game spread (NBA-45, fixed 16 Dec 2026)

**Tracking only.** Nothing here changes a board or a highlight.

## The rule (fixed before tracking starts)

* A game is **flagged** when ESPN's pre-game spread is **10 points or more** either way (owner, 16 Dec 2026).
* It counts from the **17 Dec slate** on (prospective). No other cut-off, side or market split is read from the table afterwards (NBA-40). A different rule would be a new tracking table with its own start date.

## The spread

* The daily run reads ESPN's free scoreboard (one request) once the slate day has a snapshot. Its `odds[0].spread` is the home team's line, checked against the `details` text (e.g. "BOS -11.5"). A contradiction is recorded as unknown.
* For each game, the **first reading taken before tip-off** is kept in `tracking/spreads/<slate day>.json` in nba-betting-data and never overwritten. That's the spread right after the decision snapshot.

## The table

The "Blowout risk" section of `tracking/results.md` shows every settled morning line from 17 Dec, split into flagged and unflagged games and by the board's side (over or under). For each group:
* the bookmaker's margin-free chance for that side, and how often it happened;
* the difference, with a 95% range clustered by player-game;
* highlights won/lost and their profit (second).

The question: in games with a 10+ point spread, do overs fall short of the bookmaker's price, or unders beat it? Only a clear answer over several weeks would justify using it on the board, and that needs the owner's OK.

Not covered yet: the starter/bench split from the issue. The store has no starter flag; ESPN's box scores do, so it can be added later as a separate, fixed rule.
