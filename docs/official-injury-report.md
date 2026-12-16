# Official NBA injury report next to ESPN's (NBA-44, 16 Dec 2026)

**Tracking only.** The board still uses ESPN's injury report. Nothing here changes a board or a highlight.

## Where it comes from

The league publishes its injury report as a public PDF about every 15 minutes (US Eastern time):
`https://ak-static.cms.nba.com/referee/injury/Injury-Report_<YYYY-MM-DD>_<hh>_<mm><AM|PM>.pdf`.
A probe on 16 Dec confirmed that GitHub's servers can download it. NBA.com's stats pages block cloud servers, but this CDN doesn't. Free, and no OddsPapi request.

## How it's read

`history/nba-injury-report.mjs` reads the PDF in plain JavaScript, with no extra tools:
* The PDFs are made by GemBox.Document: plain fonts, compressed page streams, each table cell drawn inside its own clipping rectangle.
* The column edges come from the header row on page 1. Game, time, matchup and team carry over from the row above.
* A reason that runs over a page break is joined back onto its row. Teams marked "NOT YET SUBMITTED" are kept separately.
* **Fails closed:** an unknown status, a row without a player or a missing header makes the whole report unreadable. Nothing is guessed.
* Checked against `pdftotext` on the real reports of 15 Dec 17:30 ET (94 players) and 16 Dec 15:00 ET (130 players): every name and status matched.

## What the daily run does

For every ESPN injury report saved with a snapshot in the last 72 hours, the run fetches the official report **published at or before that snapshot**. That's the 15-minute slot at or before the snapshot time, stepping back up to 4 slots if one is missing. It saves the result once as `raw/injuries/nba-official-<snapshot stamp>.json.gz` in nba-betting-data, next to `snapshot-injuries-<stamp>.json.gz`. A report that can't be fetched or read is logged and tried again on a later run, never saved as empty.

## Tracking

`tracking/results.md` has a section "Injury reports: official NBA vs ESPN". For every frozen board whose games are final and that has both reports, it shows per source:
* players listed out, and how many of them played anyway;
* players listed uncertain (questionable or doubtful; ESPN also day-to-day), and how many played or sat;
* players only that source listed, and how many of them sat.

"Sat" means the player isn't in the box score of a game his team played. Names that can't be matched to exactly one stored player are left out.

## Next

Only if tracking shows the official report catches absences ESPN misses: use it on the board (an uncertain status in either report → no highlight). That needs the owner's OK.
