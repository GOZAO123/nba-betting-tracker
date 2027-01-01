# Hockey Tracker (Linear project "Hockey Tracker", NBA-50..54)

Tracking only, never picks. Untested model until the backtest (NBA-53) and tracking say otherwise.

- **Leagues now:** NHL (api-web.nhle.com), Liiga (liiga.fi/api/v2/games), DEL (penny-del.org team schedule pages), Czech Extraliga (hokej.cz match lists, period scores), SHL (shl.se's own `api/sports-v2/game-schedule`, final score + OT/SO flags), ICE Hockey League and Metal Ligaen (the JSON files the leagues' own sites load from their stats provider, `<league>.hokejovyzapis.cz/league-matches/<season>/1.json` on S3, period scores). All free, no keys, undocumented and may change. Regular season only.
- **Slovak Extraliga (NBA-55, `hockey/sk-tasr.mjs`):** hockeyslovakia.sk blocks automated requests (Cloudflare) and the federation API needs a login, so results come from the result lines in TASR's hockey reports (teraz.sk, the Slovak news agency; robots.txt allows crawling; only scores are read, nothing republished). The schedule is the Betano snapshot (OddsPapi tournament 236). A fixture settles from the TASR game with the same clubs first reported within 3 days. Lines whose periods, final score and pp/sn do not add up, reports that disagree, and results that Slovan's or Poprad's club pages (federation data) contradict are never settled. Cache: `raw/hockey/SK/tasr.json.gz`; one-time back-fill to 1 Sep 2025 by `hockey-sk-backfill.yml` (`--sk-backfill`), after which the daily run reads only the newest listing pages.
- **Not yet:** Swiss NLA (SIHF API says public access is not allowed; needs permission, NBA-59), AHL (NBA-60).
- **Markets:** regular-time 1X2 and total goals (both Betano.pt and bwin.pt settle these on 60 minutes). Regulation score = final score for REG games; for OT/SO games both teams had min(home, away).
- **Model `hockey-poisson-v0`** (`hockey/poisson-model.mjs`): team attack/defence + home ice, Poisson goals, time-decay half-life 90 days, ridge 40 towards league average, regulation draw scaled to the share of draws seen in training. Settings come from a quick walk-forward on 170 Liiga games (15 Oct–17 Dec 2026): log loss 1.053 vs 1.062 for the league-average baseline. That is a tiny, unproven difference.
- **Daily run:** `hockey/daily-run.mjs` in `nba-betting-data` (`.github/workflows/hockey.yml`). Freezes a forecast per game of the slate (06:00 Lisbon rollover) before puck drop, never changes it, and settles it later. Output: `tracking/hockey/today.md`, `forecasts-<day>.json`, `results.md`.

## Bookmaker odds (owner, 18 Dec 2026)

- `functions/hockey-odds.js`, inside the same scheduled tick as the NBA snapshots. One-time setup (3 requests: tournaments, participants, markets for sport 15), then one `/v4/odds-by-tournaments` request a day between 15:45 and 16:25 Lisbon (2 attempts) for Betano's NHL, Liiga and DEL odds.
- Daily limit 8 (was 6). Hockey uses only what is left after keeping 5 for the NBA, and at most 3 a day (`functions/oddspapi-budget.js`).
- Stored: `_internal/hockeyOddsSetup` (league IDs), `_internal/hockeyParticipants`, `_internal/hockeyMarkets` (gzipped), `hockeyOddsSnapshots/<day>` (gzipped reply). The hockey run reads them, matches games and compares prices with the frozen forecasts (next step).

### Update (18 Dec 2026, late)
- 10 Betano leagues in 2 requests a day: A = NHL 234, Liiga 134, DEL 225, CZ 237, SK 236; B = National League 128, SHL 261, AHL 844, ICE Hockey League 256, Denmark 257. Stored as `hockeyOddsSnapshots/<day>` and `<day>-B`.
- Markets used: 153 Regular Time Result (1/X/2); 1522/1524/1526/1528/1530 Total 4.5/5/5.5/6/6.5 for 60 minutes (151 and 15154+ include overtime: not used).
- Closing prices: 07:00-11:30 Lisbon, free `/v4/historical-odds` per finished game of the last 5 slates, also games the 12:00 reply had no Betano odds for (their price at the snapshot time is kept as `fillAtSnapshot`, a labelled research fill, never official) (3 s apart, max 25 per tick), only the markets above kept, in `hockeyClosing/<fixtureId>`.
- Function timeout 120 -> 300 s for the closing-price ticks.
- 19 Dec (owner): snapshot window moved to 12:00-12:40 Lisbon every day (weekend Liiga 15:00, SHL 14:00, Sunday DEL ~13:00). Closing prices moved to 07:00-11:30 so they never overlap the snapshot window.
- 19 Dec (owner): the function starts the hockey run itself (`startHockeyRun`, same GitHub token as the NBA run): right after each saved hockey snapshot, and once in each daily slot 06:30, 12:45 and 22:30 Lisbon (state in `_internal/hockeyRunSlots`). GitHub's own schedule stays as a fallback; it started runs hours late.

## App board and highlights (19 Dec 2026)

The 🏒 Hockey tab follows the Design canvas "Hockey board redesign: sportsbook dark" (owner, 19 Dec): a summary panel and one list of game cards (no separate Highlights view). Highlighted games get a green border and a band naming the bet; a "Highlights only" button filters. Each card: underdog badge, tug-of-war bar of the 1X2 chances with how clear the favourite is, 1X2 boxes (fair price and Betano price, ▲ when Betano pays more than fair), the 60-minute result, and the total-goals ladder. Lines per game: 1X2 after 60 minutes and total goals over/under 4.5, 5.5 and 6.5 (`hockey/lines.mjs`).

- **Highlight rule hk-hl-v1 (owner, 19 Dec):** value ≥ +3% at Betano (value = model chance × price − 1), at most one 1X2 and one total-goals highlight per game (best value of each). The chance is the model's own: no blend with Betano yet.
- A price counts only if its snapshot was taken before puck drop (`takenAt` in `prices-<day>.json`), or it is one of the owner's 18 Dec screenshots.
- The app document adds `lines` per game, `history` (every highlight, with profit at 1u) and `calib` (calibration bins). 📈 Results → 🏒 Hockey shows tiles, profit over time with the luck band, calibration, breakdowns by league / market / value, and the finished highlights.
- ★ marks the model's most likely 1X2 outcome in cards and the table (owner, 18 Dec), whether or not it is a highlight.
