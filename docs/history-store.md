# Historical box-score store

Real NBA player box scores in a local SQLite file, for backtesting the research models (Linear NBA-7, M2).

## Source

`stats.nba.com/stats/leaguegamelog` with `PlayerOrTeam=P`. This is the endpoint that the `nba_api` Python package wraps as `LeagueGameLog`. One request returns every player box score of a season and season type (about 26,000 rows, about 5 MB). There's no API key. The command waits between seasons and retries at most twice.

NBA.com has its own Terms of Use. This is for private, non-commercial research at a few requests per run.

## Use

```
node history/update-history.mjs --season 2023-24 --season 2024-25 --season 2025-26
node history/update-history.mjs --season 2025-26 --season-type Playoffs
node history/update-history.mjs --from-file data/raw/<file>.json      # re-import, no network
```

The command prints a JSON report: rows inserted, unchanged and corrected per import, then games, players and player-games per season.

Files go under `data/`, which Git ignores:

- `data/raw/`: every response exactly as received, named by season, season type and fetch time.
- `data/history.sqlite`: the store.

## What the store keeps

| Table | Contents |
| --- | --- |
| `import_run` | Source, season, fetch time, SHA-256 and size of the raw file, row counts |
| `game` | Game ID, season, season type, date, home and away team |
| `player_game` | One box score per player and game: minutes, shooting, rebounds, assists, steals, blocks, turnovers, fouls, points, plus-minus |
| `player_game_revision` | The previous values whenever a later import changed a box score |
| `team`, `player` | IDs, abbreviations and names |

Re-importing the same data changes nothing. Columns are read by name, and a missing column stops the import. A row that fails a check is skipped and counted, for example when rebounds don't add up, the matchup is malformed or the opponent is missing. A game whose date or teams conflict with what's stored rolls back the whole import.

## Feeding the models

`history/feature-export.mjs` turns a player's stored games into the `appearances` that `player-statistical-features.mjs` expects:

- `playerHistory(store, playerId)` returns the appearances and, for each game, the cutoff to forecast it.
- Timing rule (retrospective only): a game on US date D counts as completed at D+1 09:00 UTC. The cutoff for a game on date D is D 16:00 UTC. So the previous night's game is used and same-day games aren't. Prospective forecasts keep their strict timestamps.

Neutral-site games are stored with venue `neutral` and no home team. These are international games and NBA Cup knockout games, which NBA.com lists with both teams as away. 2025-26 had 5 of them.

## First real import (8 Dec 2026)

2025-26 regular season: 1,230 games, 582 players, 26,651 box scores, 0 rejected rows, 0 incomplete games, 5 neutral-site games, 83 zero-minute rows (treated as did-not-play). One request.

## Known limits

- The game log lists only players who appeared. A DNP doesn't show up as a row. A 0-minute row is treated as did-not-play.
- Minutes are whole minutes in this endpoint.
- IDs are NBA.com IDs. Mapping them to ESPN or Big Balls IDs isn't done here.
