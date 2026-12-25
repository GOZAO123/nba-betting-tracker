#!/usr/bin/env python3
"""NBA-72: team and player box scores for NCAA men's basketball from the SportsDataverse
hoopR-mbb-data releases (ESPN data, CC BY 4.0, https://github.com/sportsdataverse/hoopR-mbb-data).
Downloads team_box_<season>.csv and player_box_<season>.csv for 2026 (= 2025-26) and 2027
(= 2026-27), keeps only the columns the models use, and writes compact JSON:
  raw/ncaa/box/team-<season>.json     { game_id: { team_id: [fgm, fga, 3pm, 3pa, ftm, fta, orb, drb, tov, pts] } }
  raw/ncaa/box/players-<season>.json  { game_id: { team_id: [[athlete_id, minutes, starter], ...] } }
No key. Files are re-downloaded each run (the current season grows daily)."""
import csv, gzip, io, json, os, sys, urllib.request

DATA = sys.argv[sys.argv.index('--data') + 1] if '--data' in sys.argv else '.'
BASE = 'https://github.com/sportsdataverse/sportsdataverse-data/releases/download'
OUT = os.path.join(DATA, 'raw/ncaa/box'); os.makedirs(OUT, exist_ok=True)
csv.field_size_limit(10**8)

def rows(tag, name):
    url = f'{BASE}/{tag}/{name}'
    with urllib.request.urlopen(urllib.request.Request(url, headers={'User-Agent': 'nba-betting-tracker research'}), timeout=300) as r:
        data = r.read()
    if name.endswith('.gz'): data = gzip.decompress(data)
    return csv.DictReader(io.StringIO(data.decode('utf-8')))

def i(x):
    try: return int(float(x))
    except (TypeError, ValueError): return None

summary = []
for season in (2026, 2027):
    team = {}
    n = 0
    for r in rows('espn_mens_college_basketball_team_boxscores', f'team_box_{season}.csv'):
        g, t = r['game_id'], r['team_id']
        team.setdefault(g, {})[t] = [i(r['field_goals_made']), i(r['field_goals_attempted']), i(r['three_point_field_goals_made']),
            i(r['three_point_field_goals_attempted']), i(r['free_throws_made']), i(r['free_throws_attempted']),
            i(r['offensive_rebounds']), i(r['defensive_rebounds']), i(r['total_turnovers'] or r['turnovers']), i(r['team_score'])]
        n += 1
    json.dump(team, open(os.path.join(OUT, f'team-{season}.json'), 'w'), separators=(',', ':'))
    players = {}
    m = 0
    for r in rows('espn_mens_college_basketball_player_boxscores', f'player_box_{season}.csv'):
        if r.get('did_not_play') in ('TRUE', 'True', 'true'): continue
        mins = r.get('minutes')
        try: mins = round(float(mins), 1)
        except (TypeError, ValueError): continue
        players.setdefault(r['game_id'], {}).setdefault(r['team_id'], []).append([i(r['athlete_id']), mins, 1 if r.get('starter') in ('TRUE', 'True', 'true') else 0])
        m += 1
    json.dump(players, open(os.path.join(OUT, f'players-{season}.json'), 'w'), separators=(',', ':'))
    summary.append(f'{season}: {n} team rows ({len(team)} games), {m} player rows ({len(players)} games)')
print('\n'.join(summary))
