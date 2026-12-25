#!/usr/bin/env python3
"""Tennis (owner, 25 Dec 2026): player ratings for lower-tier tennis, RETROSPECTIVE walk-forward.
Results: archive of Jeff Sackmann's tennis data (github.com/Aneeshers/tennis-sackmann-archive,
CC BY-NC-SA 4.0, personal non-commercial use). Men: ATP main + qualifying/Challenger + ITF
futures; women: WTA main + qualifying/ITF, one rating pool per tour so players moving between
levels keep one rating. 2022-2024 warm the ratings up; 2025 - Jun 2026 is scored.
Each match is forecast only from matches played before it (earlier tournaments, or earlier
rounds of the same tournament). Variants are fixed here; they are scored by log loss on
Challenger and ITF matches, with ranking-based and coin-flip baselines.
Writes one row per scored match with every variant's probability for the first-listed player,
for the odds comparison later."""
import csv, glob, math, os, sys, collections
import numpy as np

ARCH = sys.argv[sys.argv.index('--archive') + 1]
OUT = sys.argv[sys.argv.index('--out') + 1]
ROUND = {'Q1': 1, 'Q2': 2, 'Q3': 3, 'Q4': 4, 'ER': 5, 'R128': 6, 'R64': 7, 'R32': 8, 'R16': 9, 'QF': 10, 'SF': 11, 'F': 12, 'RR': 9, 'BR': 11}

def level(tour, f, lv):
    if 'futures' in f or (tour == 'wta' and 'itf' in f and lv not in ('C',) and lv.isdigit()): return 'ITF'
    if lv == 'C': return 'Challenger'   # ATP Challenger, WTA 125 (C)
    if 'qual' in f: return 'Qualifying'
    return 'Tour'

def games_share(score):
    w = l = 0
    for s in score.replace('RET', '').replace('W/O', '').split():
        s = s.split('(')[0]
        if '-' in s:
            try: a, b = s.split('-'); w += int(a); l += int(b)
            except ValueError: pass
    return w / (w + l) if w + l >= 6 else None

rows_out = []
for tour in ('atp', 'wta'):
    ms = []
    for f in sorted(glob.glob(os.path.join(ARCH, tour, f'{tour}_matches*_202[2-6].csv'))):
        fn = os.path.basename(f)
        for r in csv.DictReader(open(f, encoding='utf-8', errors='replace')):
            if not r['winner_id'] or not r['loser_id'] or 'W/O' in r['score'] or not r['score'].strip(): continue
            ms.append({'date': r['tourney_date'], 'tid': r['tourney_id'], 'round': ROUND.get(r['round'], 8), 'num': int(r['match_num'] or 0),
                       'surface': r['surface'] or 'Hard', 'level': level(tour, fn, r['tourney_level']), 'w': r['winner_id'], 'l': r['loser_id'],
                       'wr': float(r['winner_rank']) if r['winner_rank'] else None, 'lr': float(r['loser_rank']) if r['loser_rank'] else None,
                       'gs': games_share(r['score']), 'ret': 'RET' in r['score'], 'wn': r['winner_name'], 'ln': r['loser_name'], 'tname': r['tourney_name']})
    # de-duplicate (a tournament can appear in two files) and order
    seen = set(); ms2 = []
    for m in ms:
        k = (m['tid'], m['w'], m['l'], m['round'])
        if k in seen: continue
        seen.add(k); ms2.append(m)
    ms = sorted(ms2, key=lambda m: (m['date'], m['tid'], m['round'], m['num']))
    # rating variants
    V = {
      'elo k32': dict(k='fixed', K=32, surf=0.0, mov=False),
      'elo 538-k': dict(k='538', surf=0.0, mov=False),
      'elo 538-k + surface 50%': dict(k='538', surf=0.5, mov=False),
      'elo 538-k + surface 100%': dict(k='538', surf=1.0, mov=False),
      'elo 538-k, games won': dict(k='538', surf=0.0, mov=True),
      'elo 538-k + surface 50%, games won': dict(k='538', surf=0.5, mov=True),
    }
    R = {v: collections.defaultdict(lambda: 1500.0) for v in V}
    S = {v: collections.defaultdict(lambda: 1500.0) for v in V}   # surface ratings keyed (player, surface)
    N = collections.defaultdict(int); NS = collections.defaultdict(int)
    p = lambda d: 1 / (1 + 10 ** (-d / 400))
    # group by (date, tid, round): forecasts for a round use ratings from before that round
    for key, grp in __import__('itertools').groupby(ms, key=lambda m: (m['date'], m['tid'], m['round'])):
        grp = list(grp)
        scored = grp[0]['date'] >= '20250101' and grp[0]['level'] in ('Challenger', 'ITF')
        if scored:
            for m in grp:
                # first-listed player = alphabetical by id, so the winner is not always first
                a, b = sorted([m['w'], m['l']]); y = 1 if a == m['w'] else 0
                row = {'tour': tour, 'date': m['date'], 'level': m['level'], 'surface': m['surface'], 'tname': m['tname'],
                       'a': a, 'b': b, 'a_name': m['wn'] if a == m['w'] else m['ln'], 'b_name': m['ln'] if a == m['w'] else m['wn'], 'y': y,
                       'na': N[a], 'nb': N[b], 'ret': int(m['ret'])}
                ra = m['wr'] if a == m['w'] else m['lr']; rb = m['lr'] if a == m['w'] else m['wr']
                row['rank_a'] = ra; row['rank_b'] = rb
                for v, c in V.items():
                    d = (1 - c['surf']) * (R[v][a] - R[v][b]) + c['surf'] * (S[v][(a, m['surface'])] - S[v][(b, m['surface'])])
                    row[v] = p(d)
                rows_out.append(row)
        for m in grp:
            w, l = m['w'], m['l']
            for v, c in V.items():
                for table, nw, nl, kw, kl in ((R[v], N[w], N[l], w, l), (S[v], NS[(w, m['surface'])], NS[(l, m['surface'])], (w, m['surface']), (l, m['surface']))):
                    e = p(table[kw] - table[kl])
                    kf = (lambda n: c['K']) if c['k'] == 'fixed' else (lambda n: 250 / (n + 5) ** 0.4)
                    outcome = 1.0
                    if c['mov'] and m['gs'] is not None: outcome = min(1.0, 0.5 + 1.5 * (m['gs'] - 0.5))   # blowouts count more
                    table[kw] += kf(nw) * (outcome - e); table[kl] -= kf(nl) * (outcome - e)
            N[w] += 1; N[l] += 1; NS[(w, m['surface'])] += 1; NS[(l, m['surface'])] += 1
    print(tour, len(ms), 'matches read', file=sys.stderr)

cols = list(rows_out[0].keys())
with open(OUT, 'w', newline='') as fh:
    wr = csv.DictWriter(fh, fieldnames=cols); wr.writeheader(); wr.writerows(rows_out)

# accuracy by level: log loss, Brier, % right; baselines: coin flip and better ranking (logistic on log-rank ratio fitted on 2025 H1 only)
import pandas as pd
df = pd.DataFrame(rows_out)
df = df[df.na.ge(5) & df.nb.ge(5) & df.ret.eq(0)]
def ll(p, y): p = np.clip(p, 1e-4, 1 - 1e-4); return float(-(y * np.log(p) + (1 - y) * np.log(1 - p)).mean())
ok = df.rank_a.notna() & df.rank_b.notna()
x = np.log(df.rank_b.where(ok, 1) / df.rank_a.where(ok, 1))
fit = (df.date < '20250701') & ok
# 1-parameter logistic fit by grid search on the fit window
best = min(np.linspace(0.05, 2, 80), key=lambda s: ll(1 / (1 + np.exp(-s * x[fit])), df.y[fit]))
df['ranking'] = np.where(ok, 1 / (1 + np.exp(-best * x)), np.nan)
V = [c for c in df.columns if c.startswith('elo')] + ['ranking']
print('\nScored: 2025-01 to 2026-06, both players with 5+ earlier matches, no retirements.')
for (tour, lv), g in df.groupby(['tour', 'level']):
    g2 = g[g.ranking.notna()]
    print(f'\n{tour.upper()} {lv}: {len(g)} matches (coin flip log loss 0.693)')
    for v in V:
        gg = g2 if v == 'ranking' else g
        print(f'  {v:40s} log loss {ll(gg[v].values, gg.y.values):.4f}  Brier {float(((gg[v]-gg.y)**2).mean()):.4f}  right {float(((gg[v] > .5) == (gg.y == 1)).mean()):.1%}')
