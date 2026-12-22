# Minutes projection study (22 Dec 2026)

Owner's question after Jose Alvarado (21 Dec: 29 minutes vs usual 8.8; 7 closing unders lost): can we know the minutes before the game?

## The news was there

At the 21:30 snapshot both injury reports (ESPN and the NBA's official one) listed Brunson, Clarkson and McBride out. The board kept Alvarado near his usual role (PTS forecast 4.6, Betano line 8.5).

## Projection tested

A team plays 240 minutes. Minutes left over after tonight's players take their usual minutes (mean of last 5 games) go to the players who play, weighted by usual^-0.5 (bench players absorb a bit more) and by style similarity to the missing players (assists, rebounds, threes per minute). Settings chosen on 2024-25 only (`history/minutes-projection-study.py tune`), then fixed.

Walk-forward test, every player-game with 3+ earlier games this season. Who played is taken from the box score; live, the injury report gives it, so late scratches will make the live version slightly worse.

| Season | Player-games | Error, usual minutes | Error, projection | Games with 20+ minutes freed: usual | projection |
| --- | ---: | ---: | ---: | ---: | ---: |
| 2025-26 | 24,920 | 5.01 min | 4.63 min (−7.5%) | 6.34 | 5.08 (−20%) |
| 2026-27 to 21 Dec | 8,109 | 4.73 min | 4.41 min (−6.7%) | 5.92 | 4.79 (−19%) |

When the projection adds 5+ minutes, the player really plays 5+ more 63–66% of the time. It still misses most jumps (catches 10–13%): many are coaching choices, foul trouble and blowouts.

Alvarado: 18 Dec usual 7.4, projection 10.8, actual 17; 21 Dec usual 8.8, projection 16.7, actual 29.

## Effect on the closing highlights, 8–21 Dec (rough)

Scaling each forecast by projection / usual: 27 of 448 highlights end up on the wrong side of the line (would not be highlighted). Those went 10 won, −5.66u (−21% ROI); the other 421 went −2%. Only 2 of Alvarado's 7 flip. This double-counts with the model's own absence terms and the numbers are small.

## Next

Not on the official board before the 24 Dec review (NBA-40 rules). Proposed: a tracking-only shadow board with projected minutes, from the first slate after the owner's OK.
