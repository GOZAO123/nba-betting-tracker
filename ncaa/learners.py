#!/usr/bin/env python3
"""NBA-72: learner search on the point-in-time feature table (ncaa/features.mjs).
RETROSPECTIVE walk-forward, retrained every Monday on all earlier games (both seasons).
Everything below was fixed before the first run.

Feature groups (margin target uses the margin version of each rating, total target the total):
  RATE  every rating system's own forecast (online, points flat/30d, efficiency x6)
  EFF   efficiency components (60-day, 3-pt luck adjusted): home/away expected efficiency, pace
  FF    opponent-adjusted four factors for both sides (shooting, turnovers, off. rebounds, FT rate)
  CTX   neutral, conference game, day of season, rest days, availability, games played
  MKT   the opening line (optional extra input)
Learners: ridge (4 strengths), Huber (2), each on all 15 non-empty mixes of RATE/EFF/FF/CTX,
  with and without MKT, with and without squared/interaction terms; gradient boosting
  (8 settings) on all groups with and without MKT; and each rating system alone.
Ranking: average miss (MAE) on 1 Dec 2025 - 31 Jan 2026 games that have DraftKings lines.
Validation once on 1 Feb - 7 Apr 2026; 2026-27 from 1 Dec shown as "seen before".
Also: mixes (averages) of the top 3/5/10 by selection MAE. The finalists are then bet at the
closing line (edge 1/2/3 points) for information."""
import itertools, json, sys, warnings
import numpy as np, pandas as pd
from sklearn.linear_model import Ridge, HuberRegressor
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.preprocessing import StandardScaler, PolynomialFeatures
from sklearn.pipeline import make_pipeline
warnings.filterwarnings('ignore')

src = sys.argv[sys.argv.index('--features') + 1]
out = sys.argv[sys.argv.index('--out') + 1]
df = pd.read_csv(src)
df['day'] = pd.to_datetime(df['day'])
PER = {'select': ('2025-12-01', '2026-01-31'), 'validate': ('2026-02-01', '2026-04-07'), 'seen': ('2026-12-01', '2027-06-30')}
df['period'] = None
for p, (a, b) in PER.items(): df.loc[(df.day >= a) & (df.day <= b), 'period'] = p
df['open_m'] = -df['open_spread']; df['close_m'] = -df['close_spread']
eff = [c for c in df.columns if c.startswith('eff_') and c.endswith('_m')]
RATE = {'margin': ['online_m', 'pts_flat_m', 'pts_30_m'] + eff, 'total': ['online_t', 'pts_flat_t', 'pts_30_t'] + [c[:-2] + '_t' for c in eff]}
GROUPS = {
  'EFF': ['eff_60_luck_eh', 'eff_60_luck_ea', 'eff_60_luck_p'],
  'FF': [f'ff_{s}_{k}' for s in 'ha' for k in ('efg', 'tov', 'orb', 'ftr')],
  'CTX': ['neutral', 'conf', 'day_of_season', 'rest_h', 'rest_a', 'avail_h', 'avail_a', 'gp_min'],
}
MKT = {'margin': ['open_m'], 'total': ['open_total']}
train_ok = df.day_of_season >= 14
mondays = sorted(set(d - pd.Timedelta(days=d.weekday()) for d in df.loc[df.period.notna(), 'day']))

def walk(features, make, target, need_line):
    """Forecasts for every evaluated row, refitting each Monday on all earlier usable rows."""
    pred = pd.Series(np.nan, index=df.index)
    for i, mon in enumerate(mondays):
        end = mondays[i + 1] if i + 1 < len(mondays) else mon + pd.Timedelta(days=7)
        test = df.index[(df.day >= mon) & (df.day < end) & df.period.notna() & (df.has_line == 1)]
        if not len(test): continue
        tr = df[(df.day < mon) & train_ok & df[features].notna().all(axis=1) & ((df.has_line == 1) if need_line else True)]
        if len(tr) < 300: continue
        m = make(); m.fit(tr[features].values, tr[target].values)
        ok = df.loc[test, features].notna().all(axis=1)
        pred.loc[test[ok.values]] = m.predict(df.loc[test[ok.values], features].values)
    return pred

LIN = {f'ridge{a}': (lambda a=a: make_pipeline(StandardScaler(), Ridge(alpha=a))) for a in (0.1, 1, 10, 100)}
LIN.update({f'huber{a}': (lambda a=a: make_pipeline(StandardScaler(), HuberRegressor(alpha=a, max_iter=500))) for a in (0.001, 0.1)})
POLY = {f'poly-ridge{a}': (lambda a=a: make_pipeline(StandardScaler(), PolynomialFeatures(2, include_bias=False), StandardScaler(), Ridge(alpha=a))) for a in (10, 100, 1000)}
GBM = {f'gbm lr{lr} it{it} leaves{lv}': (lambda lr=lr, it=it, lv=lv: HistGradientBoostingRegressor(learning_rate=lr, max_iter=it, max_leaf_nodes=lv, min_samples_leaf=40, l2_regularization=1.0, random_state=0))
       for lr in (0.03, 0.1) for it in (100, 300) for lv in (7, 15)}

results = {}
for target in ('margin', 'total'):
    cand = {}
    for r in RATE[target]: cand[f'{r} alone (as is)'] = df[r]   # the rating's own forecast, no learner
    names = ['RATE', 'EFF', 'FF', 'CTX']
    subsets = [s for k in range(1, 5) for s in itertools.combinations(names, k)]
    n = 0
    for sub in subsets:
        feats = sum([RATE[target] if g == 'RATE' else GROUPS[g] for g in sub], [])
        for mk in (False, True):
            f = feats + (MKT[target] if mk else [])
            lab = '+'.join(sub) + ('+MKT' if mk else '')
            for name, make in LIN.items(): cand[f'{name} [{lab}]'] = walk(f, make, target, mk); n += 1
            if len(f) <= 12:
                for name, make in POLY.items(): cand[f'{name} [{lab}]'] = walk(f, make, target, mk); n += 1
        print(target, lab, n, file=sys.stderr, flush=True)
    allf = RATE[target] + sum(GROUPS.values(), [])
    for mk in (False, True):
        for name, make in GBM.items():
            cand[f'{name} [ALL{"+MKT" if mk else ""}]'] = walk(allf + (MKT[target] if mk else []), make, target, mk)
    print(target, 'gbm done', file=sys.stderr, flush=True)
    for r in RATE[target][:1]: pass
    y = df[target]; line = df['close_m'] if target == 'margin' else df['close_total']; openl = df['open_m'] if target == 'margin' else df['open_total']
    def mae(p, per):
        k = (df.period == per) & p.notna() & line.notna(); return float((p[k] - y[k]).abs().mean()), int(k.sum())
    table = []
    for name, p in cand.items():
        if p.notna().sum() < 1000: continue
        table.append({'name': name, **{per: mae(p, per)[0] for per in PER}, 'n_select': mae(p, 'select')[1]})
    table.sort(key=lambda x: x['select'])
    # ensembles of the top k by selection MAE
    for k in (3, 5, 10, 25):
        p = pd.concat([cand[t['name']] for t in table[:k]], axis=1).mean(axis=1)
        cand[f'mix of top {k}'] = p
        table.append({'name': f'mix of top {k}', **{per: mae(p, per)[0] for per in PER}, 'n_select': mae(p, 'select')[1]})
    table.sort(key=lambda x: x['select'])
    base = {per: mae(line, per)[0] for per in PER}; base_open = {per: mae(openl, per)[0] for per in PER}
    best = table[0]
    # paired test: is the best model's miss smaller than the closing line's, game by game?
    pb = cand[best['name']]; paired = {}
    for per in PER:
        k = (df.period == per) & pb.notna() & line.notna()
        d = ((pb[k] - y[k]).abs() - (line[k] - y[k]).abs()).values
        paired[per] = {'diff': float(d.mean()), 'lo': float(d.mean() - 1.96 * d.std() / np.sqrt(len(d))), 'hi': float(d.mean() + 1.96 * d.std() / np.sqrt(len(d))), 'n': int(len(d))}
        d2 = ((pb[k] - y[k]).abs() - (openl[k] - y[k]).abs()).values
        paired[per]['vsOpen'] = {'diff': float(d2.mean()), 'lo': float(d2.mean() - 1.96 * d2.std() / np.sqrt(len(d2))), 'hi': float(d2.mean() + 1.96 * d2.std() / np.sqrt(len(d2)))}
    pd.DataFrame({'id': df['id'], 'day': df['day'].dt.strftime('%Y-%m-%d'), 'period': df['period'], 'pred': pb}).dropna().to_csv(f'{out}-{target}-best.csv', index=False)
    # betting at the close with the 5 best (information)
    bets = []
    for t in table[:5]:
        p = cand[t['name']]
        for edge in (1, 2, 3):
            for per in PER:
                k = (df.period == per) & p.notna() & line.notna()
                s = df[k]; pp = p[k]
                if target == 'margin':
                    diff = pp - s.close_m; take = diff.abs() >= edge; cover = s.margin + s.close_spread
                    home = diff > 0; push = cover == 0
                    won = np.where(home, cover > 0, cover < 0); price = np.where(home, s.close_home, s.close_away)
                else:
                    diff = pp - s.close_total; take = diff.abs() >= edge; d2 = s.total - s.close_total
                    over = diff > 0; push = d2 == 0
                    won = np.where(over, d2 > 0, d2 < 0); price = np.where(over, s.close_over, s.close_under)
                sel = take.values & ~push.values
                nb = int(sel.sum()); pf = float(np.where(won[sel], price[sel] - 1, -1).sum()) if nb else 0.0
                bets.append({'model': t['name'], 'edge': edge, 'period': per, 'bets': nb, 'won': int(won[sel].sum()) if nb else 0, 'roi': pf / nb if nb else None})
    results[target] = {'candidates': len(table), 'table': table, 'closing': base, 'opening': base_open, 'paired': paired, 'bets': bets}

json.dump(results, open(out + '.json', 'w'), indent=1)
L = ['# NCAA men\'s basketball: learner search ranked by prediction error (NBA-72)', '',
     'Retrospective walk-forward, retrained every Monday on all earlier games. Features: `ncaa/features.mjs`; learners and rules: `ncaa/learners.py`, fixed before the run. MAE = average miss in points, on games with DraftKings lines.', '']
for target in ('margin', 'total'):
    r = results[target]; b = r['table'][0]
    L += [f'## {"Margin (handicap)" if target == "margin" else "Total points"}: {r["candidates"]} candidates', '',
          '| | Selection Dec–Jan | Validation Feb–Apr | 2026-27 (seen before) |', '| --- | ---: | ---: | ---: |',
          f'| DraftKings closing line | {r["closing"]["select"]:.3f} | {r["closing"]["validate"]:.3f} | {r["closing"]["seen"]:.3f} |',
          f'| DraftKings opening line | {r["opening"]["select"]:.3f} | {r["opening"]["validate"]:.3f} | {r["opening"]["seen"]:.3f} |']
    L += [f'| {t["name"]} | {t["select"]:.3f} | {t["validate"]:.3f} | {t["seen"]:.3f} |' for t in r['table'][:15]]
    pr = r['paired']
    L += ['', f'**Best by selection: {b["name"]}.** Miss minus the closing line\'s miss, game by game (negative = the model is closer):',
          *[f'- {per}: {pr[per]["diff"]:+.3f} points (95%: {pr[per]["lo"]:+.3f} to {pr[per]["hi"]:+.3f}, {pr[per]["n"]} games)' for per in PER], '',
          'Same against the OPENING line:', *[f'- {per}: {pr[per]["vsOpen"]["diff"]:+.3f} points (95%: {pr[per]["vsOpen"]["lo"]:+.3f} to {pr[per]["vsOpen"]["hi"]:+.3f})' for per in PER], '',
          'Betting at the closing line with the 5 best (information only):', '', '| Model | Edge | Selection ROI | Validation ROI | 2026-27 ROI |', '| --- | ---: | ---: | ---: | ---: |']
    rows = {}
    for x in r['bets']: rows.setdefault((x['model'], x['edge']), {})[x['period']] = x
    fmt = lambda x: '–' if x['roi'] is None else f'{x["roi"]*100:+.1f}% ({x["bets"]})'
    L += [f'| {m} | {e} | {fmt(v["select"])} | {fmt(v["validate"])} | {fmt(v["seen"])} |' for (m, e), v in rows.items()]
    L += ['']
open(out + '.md', 'w').write('\n'.join(L))
print('\n'.join(L))
