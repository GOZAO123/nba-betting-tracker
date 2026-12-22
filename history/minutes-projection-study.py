"""Minutes projection study (owner, 22 Dec).

Baseline: a player's usual minutes = mean of his last 5 games played (what tracking shows).
Projection: the team plays 240 minutes. Minutes left over after the players who play tonight
take their usual share (because rotation players are out) go to the players who play, weighted by
  usual^a  x  style similarity to the missing players (assists, rebounds, threes per minute).
Walk-forward: everything uses earlier games only. Who plays tonight is taken from the box score
(live, the injury report gives it; late scratches make the live version a little worse).
"""
import sqlite3, math, sys, json
from collections import defaultdict, deque

db = sqlite3.connect(sys.argv[2] if len(sys.argv) > 2 and sys.argv[1] == 'db' else 'store.db')
rows = db.execute("""select g.season_start_year, g.game_date, g.game_id, pg.team_id, pg.player_id, p.name,
  pg.minutes, pg.ast, pg.reb, pg.fg3a, pg.pts from player_game pg join game g using(game_id) join player p using(player_id)
  where g.season_type='Regular Season' order by g.game_date, g.game_id""").fetchall()

games = defaultdict(lambda: defaultdict(list))   # (date, gid) -> team -> rows
order = []
for r in rows:
    k = (r[1], r[2])
    if k not in games: order.append(k)
    games[k][r[3]].append(r)

def style(hist):
    m = sum(h[0] for h in hist) or 1
    return (sum(h[1] for h in hist) / m, sum(h[2] for h in hist) / m, sum(h[3] for h in hist) / m)

def run(alpha, beta, seasons_eval, collect=False):
    hist = defaultdict(lambda: deque(maxlen=15))      # player -> (min, ast, reb, fg3a, season)
    team_recent = defaultdict(lambda: deque(maxlen=5))  # team -> list of sets of players who played
    out = []
    season_of = {}
    for k in order:
        for team, prs in games[k].items():
            season = prs[0][0]
            played = {r[4] for r in prs}
            def usual(pid):
                h = [x for x in hist[pid] if x[4] == season][-5:]
                return (sum(x[0] for x in h) / len(h), len(h)) if h else (None, 0)
            us = {}
            for r in prs:
                u, n = usual(r[4]); us[r[4]] = (u if u is not None else 12.0, n)
            # rotation players missing tonight: played in >= 2 of the team's last 5 games, usual >= 10
            recent = list(team_recent[team])
            cand = defaultdict(int)
            for s in recent:
                for pid in s: cand[pid] += 1
            missing = []
            for pid, c in cand.items():
                if pid in played or c < 2: continue
                u, n = usual(pid)
                if u is not None and u >= 10: missing.append((pid, u))
            M = 240.0 - sum(u for u, _ in us.values())
            # style of the missing minutes
            if missing:
                tot = sum(u for _, u in missing)
                ms = [0.0, 0.0, 0.0]
                for pid, u in missing:
                    st = style([x for x in hist[pid] if x[4] == season][-10:] or list(hist[pid])[-10:])
                    for i in range(3): ms[i] += st[i] * u / tot
            else:
                ms = None
            ws = {}
            for r in prs:
                u = us[r[4]][0]
                w = max(u, 1.0) ** alpha
                if ms and beta > 0:
                    h = [x for x in hist[r[4]] if x[4] == season][-10:]
                    if h:
                        st = style(h)
                        # distance in a scaled space (assists and threes matter for guards, rebounds for bigs)
                        d = math.sqrt(((st[0] - ms[0]) / 0.12) ** 2 + ((st[1] - ms[1]) / 0.15) ** 2 + ((st[2] - ms[2]) / 0.12) ** 2)
                        w *= math.exp(-beta * d)
                ws[r[4]] = w
            W = sum(ws.values()) or 1
            for r in prs:
                u, n = us[r[4]]
                proj = min(44.0, max(0.0, u + M * ws[r[4]] / W))
                if season in seasons_eval and n >= 3:
                    out.append((season, r[1], r[5], u, proj, r[6], M, len(missing)))
            for r in prs:
                hist[r[4]].append((r[6], r[7], r[8], r[9], season))
            team_recent[team].append(played)
    return out

def score(out, label):
    def mae(xs, i): return sum(abs(x[i] - x[5]) for x in xs) / len(xs)
    big = [x for x in out if x[6] >= 20]
    jump = [x for x in out if x[5] - x[3] >= 5]
    flagged = [x for x in out if x[4] - x[3] >= 5]
    hit = sum(1 for x in flagged if x[5] - x[3] >= 5)
    return {'label': label, 'n': len(out), 'mae_usual': round(mae(out, 3), 3), 'mae_proj': round(mae(out, 4), 3),
            'n_big': len(big), 'big_usual': round(mae(big, 3), 3) if big else None, 'big_proj': round(mae(big, 4), 3) if big else None,
            'jumps': len(jump), 'flagged': len(flagged), 'flag_hit': round(hit / len(flagged), 3) if flagged else None,
            'jumps_caught': round(hit / len(jump), 3) if jump else None}

if __name__ == '__main__':
    mode = sys.argv[1]
    if mode == 'tune':
        res = []
        for a in [0.0, 0.5, 1.0, 1.5]:
            for b in [0.0, 0.5, 1.0, 2.0]:
                s = score(run(a, b, {2024}), f'a={a} b={b}')
                res.append(s); print(json.dumps(s))
    else:
        a, b = float(sys.argv[2]), float(sys.argv[3])
        out = run(a, b, {2025, 2026}, True)
        for s in (2025, 2026):
            print(json.dumps(score([x for x in out if x[0] == s], f'test {s} a={a} b={b}')))
        alv = [x for x in out if 'Alvarado' in x[2] and x[1] >= '2026-12-15']
        for x in alv: print('Alvarado', x[1], 'usual %.1f proj %.1f actual %.0f missing %.0f (%d players)' % (x[3], x[4], x[5], x[6], x[7]))
