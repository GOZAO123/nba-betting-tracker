# Hockey Tracker (Linear project "Hockey Tracker", NBA-50..54)

Tracking only, never picks. Untested model until the backtest (NBA-53) and tracking say otherwise.

- **Leagues now:** NHL (api-web.nhle.com), Liiga (liiga.fi/api/v2/games), DEL (penny-del.org team schedule pages). All free, no keys, undocumented and may change.
- **Not yet:** Swiss NLA (SIHF API says public access is not allowed; needs permission), Czech and Slovak Extraliga (no free source until api-sports registration works).
- **Markets:** regular-time 1X2 and total goals (both Betano.pt and bwin.pt settle these on 60 minutes). Regulation score = final score for REG games; for OT/SO games both teams had min(home, away).
- **Model `hockey-poisson-v0`** (`hockey/poisson-model.mjs`): team attack/defence + home ice, Poisson goals, time-decay half-life 90 days, ridge 40 towards league average, regulation draw scaled to the share of draws seen in training. Settings come from a quick walk-forward on 170 Liiga games (15 Oct–17 Dec 2026): log loss 1.053 vs 1.062 for the league-average baseline. That is a tiny, unproven difference.
- **Daily run:** `hockey/daily-run.mjs` in `nba-betting-data` (`.github/workflows/hockey.yml`). Freezes a forecast per game of the slate (06:00 Lisbon rollover) before puck drop, never changes it, and settles it later. Output: `tracking/hockey/today.md`, `forecasts-<day>.json`, `results.md`.
