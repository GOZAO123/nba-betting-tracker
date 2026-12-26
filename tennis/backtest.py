#!/usr/bin/env python3
"""Tennis backtest (owner, 25 Dec 2026). RETROSPECTIVE. Rules fixed here before any model-vs-market
number was looked at (only the matching rate was checked while the download was still running).

Data: OddsPapi match lists + Pinnacle/bet365 match-winner price histories (raw/tennis/oddspapi),
results and Elo forecasts from tennis/elo.py on the Sackmann archive (CC BY-NC-SA 4.0).
Sample: Challenger, WTA 125 and ITF singles, 1 Jan - 2 Jun 2026, matched to an archive result
(same two players, archive tournament week start <= match date <= +10 days), both players with
5+ earlier matches, no retirement, and a Pinnacle price for both players before the scheduled start.

Prices: "close" = the last active price before the scheduled start; "open" = the first price.
Pinnacle's margin removed proportionally = the market's fair chance.
Model: PRIMARY "elo 538-k + surface 50%" (picked on 2025 log loss, before any odds were seen);
also reported: "elo 538-k".
Tests:
  1. Log loss, model vs Pinnacle close, paired by match, 95% range; by level.
  2. Does the model add to the market? Logistic mix of Pinnacle open (logit) and model (logit),
     fitted on Jan-Feb, tested on Mar-Jun, vs Pinnacle close.
  3. Betting at bet365's pre-start price where model chance x price >= 1.05: bets, win rate, ROI
     with 95% range, and value against Pinnacle's fair close (price x fair - 1). Same at Pinnacle.
  4. Betting at Pinnacle's OPENING price where model x price >= 1.05: ROI and how the price moved
     by the close (closing-line value)."""
import glob, json, math, re, sys, unicodedata
import numpy as np, pandas as pd

DATA = sys.argv[sys.argv.index('--data') + 1]
ELO = sys.argv[sys.argv.index('--elo') + 1]
MATCH_ONLY = '--match-only' in sys.argv
PRIMARY, SECOND = 'elo 538-k + surface 50%', 'elo 538-k'

def norm(n):
    n = unicodedata.normalize('NFKD', str(n)).encode('ascii', 'ignore').decode().lower()
    n = re.sub(r'\(.*?\)', '', n).strip()
    if ',' in n: last, first = n.split(',', 1); n = f'{first.strip()} {last.strip()}'
    return re.sub(r'[^a-z ]', ' ', n).split()
def key(n): t = norm(n); return (t[-1], t[0][0]) if t else None   # surname + first initial

fx = [m for f in sorted(glob.glob(f'{DATA}/raw/tennis/oddspapi/fixtures/*.json')) for m in json.load(open(f))['matches']]
od = {}
for f in glob.glob(f'{DATA}/raw/tennis/oddspapi/odds/*.json'): od.update(json.load(open(f)))
elo = pd.read_csv(ELO, dtype={'a': str, 'b': str, 'date': str})
elo = elo[elo.date >= '20251215']
elo['tdate'] = pd.to_datetime(elo.date, format='%Y%m%d')
elo['ka'] = elo.a_name.map(key); elo['kb'] = elo.b_name.map(key)
idx = {}
for i, r in elo.iterrows(): idx.setdefault(frozenset([r.ka, r.kb]), []).append(i)

def pre(hist, start):
    s = [h for h in hist if h[0] < start and h[2] == 1 and h[1] and h[1] > 1]
    return (s[0][1], s[-1][1]) if s else (None, None)

rows, unmatched, noodds = [], 0, 0
for m in fx:
    rec = od.get(m['id'])
    if rec is None: continue
    k1, k2 = key(m['p1']), key(m['p2'])
    cands = [i for i in idx.get(frozenset([k1, k2]), []) if elo.at[i, 'tdate'] <= pd.Timestamp(m['start'][:10]) <= elo.at[i, 'tdate'] + pd.Timedelta(days=10)]
    if len(cands) != 1: unmatched += 1; continue
    e = elo.loc[cands[0]]
    p1_is_a = (k1 == e.ka)
    out = {'id': m['id'], 'start': m['start'], 'level': m['level'], 'month': m['start'][5:7], 'y1': e.y if p1_is_a else 1 - e.y,
           'n_ok': int(e.na >= 5 and e.nb >= 5), 'ret': int(e.ret)}
    for v in (PRIMARY, SECOND): out[v] = e[v] if p1_is_a else 1 - e[v]
    ok = False
    for book in ('pinnacle', 'bet365'):
        b = rec.get(book)
        o1, c1 = pre(b['p1'], m['start']) if b else (None, None)
        o2, c2 = pre(b['p2'], m['start']) if b else (None, None)
        out.update({f'{book}_o1': o1, f'{book}_c1': c1, f'{book}_o2': o2, f'{book}_c2': c2})
        if book == 'pinnacle' and c1 and c2: ok = True
    if not ok: noodds += 1
    rows.append(out)
df = pd.DataFrame(rows)
with_any = sum(1 for m in fx if m['id'] in od)
print(f'Matches downloaded: {with_any}; matched to an archive result: {len(df)}; unmatched: {unmatched}; matched without a Pinnacle pre-start price: {noodds}')
print(df.groupby('level').size().to_dict())
if MATCH_ONLY: sys.exit(0)

d = df[(df.n_ok == 1) & (df.ret == 0) & df.pinnacle_c1.notna() & df.pinnacle_c2.notna()].copy()
fair = lambda a, b: (1 / a) / (1 / a + 1 / b)
d['mkt'] = fair(d.pinnacle_c1, d.pinnacle_c2)
d['mkt_open'] = np.where(d.pinnacle_o1.notna() & d.pinnacle_o2.notna(), fair(d.pinnacle_o1, d.pinnacle_o2), np.nan)
ll = lambda p, y: -(y * np.log(np.clip(p, 1e-4, 1 - 1e-4)) + (1 - y) * np.log(np.clip(1 - p, 1e-4, 1 - 1e-4)))
L = ['# Tennis backtest: Elo vs Pinnacle (Challenger, WTA 125, ITF; Jan-Jun 2026)', '',
     'Retrospective. Rules fixed in `tennis/backtest.py` before looking at results. Results: Sackmann archive (CC BY-NC-SA 4.0); prices: OddsPapi historical odds (Pinnacle, bet365).', '',
     f'{len(d)} matches in the sample.', '', '## 1. Forecast accuracy (log loss, lower is better; coin flip 0.693)', '',
     '| Level | Matches | Pinnacle close | Pinnacle open | ' + PRIMARY + ' | ' + SECOND + ' | Model minus close (95%) |', '| --- | ---: | ---: | ---: | ---: | ---: | --- |']
for lv, g in [('All', d)] + list(d.groupby('level')):
    diff = ll(g[PRIMARY], g.y1) - ll(g.mkt, g.y1)
    go = g[g.mkt_open.notna()]
    L.append(f'| {lv} | {len(g)} | {ll(g.mkt, g.y1).mean():.4f} | {ll(go.mkt_open, go.y1).mean():.4f} | {ll(g[PRIMARY], g.y1).mean():.4f} | {ll(g[SECOND], g.y1).mean():.4f} | {diff.mean():+.4f} ({diff.mean()-1.96*diff.std()/math.sqrt(len(g)):+.4f} to {diff.mean()+1.96*diff.std()/math.sqrt(len(g)):+.4f}) |')
# 2. mix with the opening line
from sklearn.linear_model import LogisticRegression
lg = lambda p: np.log(np.clip(p, 1e-4, 1 - 1e-4) / (1 - np.clip(p, 1e-4, 1 - 1e-4)))
dm = d[d.mkt_open.notna()].copy()
tr, te = dm[dm.month <= '02'], dm[dm.month >= '03']
X = lambda g: np.c_[lg(g.mkt_open), lg(g[PRIMARY])]
lr = LogisticRegression(C=1e6).fit(X(tr), tr.y1)
pm = lr.predict_proba(X(te))[:, 1]
d2 = ll(pm, te.y1.values) - ll(te.mkt.values, te.y1.values)
d3 = ll(te.mkt_open.values, te.y1.values) - ll(te.mkt.values, te.y1.values)
L += ['', '## 2. Does the model add anything to the market?', '',
      f'Mix of Pinnacle open and the model, fitted on Jan–Feb ({len(tr)} matches), weights open {lr.coef_[0][0]:.2f}, model {lr.coef_[0][1]:.2f}; tested on Mar–Jun ({len(te)}):',
      f'- Mix minus Pinnacle close: {d2.mean():+.4f} (95%: {d2.mean()-1.96*d2.std()/math.sqrt(len(te)):+.4f} to {d2.mean()+1.96*d2.std()/math.sqrt(len(te)):+.4f})',
      f'- Pinnacle open minus Pinnacle close: {d3.mean():+.4f} (how much the market itself improves before the start)', '']
# 3/4. betting
def bets(g, book, which, edge=1.05):
    out = []
    for _, r in g.iterrows():
        for side, p, y in ((1, r[PRIMARY], r.y1), (2, 1 - r[PRIMARY], 1 - r.y1)):
            price = r[f'{book}_{which}{side}']
            if not price or not np.isfinite(price) or p * price < edge: continue
            fairc = r.mkt if side == 1 else 1 - r.mkt
            out.append({'won': y, 'pf': price - 1 if y else -1, 'clv': price * fairc - 1, 'level': r.level})
    return pd.DataFrame(out)
L += ['## 3–4. Betting where the model sees 5%+ value (information)', '', '| Where | Bets | Won | ROI (95%) | Value vs Pinnacle fair close |', '| --- | ---: | ---: | --- | ---: |']
for book, which, name in (('bet365', 'c', 'bet365, last price before the start'), ('pinnacle', 'c', 'Pinnacle, last price before the start'), ('pinnacle', 'o', 'Pinnacle, opening price')):
    b = bets(d, book, which)
    if len(b) == 0: L.append(f'| {name} | 0 | – | – | – |'); continue
    se = b.pf.std() / math.sqrt(len(b))
    L.append(f'| {name} | {len(b)} | {int(b.won.sum())} ({b.won.mean():.1%}) | {b.pf.mean():+.1%} ({b.pf.mean()-1.96*se:+.1%} to {b.pf.mean()+1.96*se:+.1%}) | {b.clv.mean():+.1%} |')
open(f'{DATA}/tracking/tennis-backtest.md', 'w').write('\n'.join(L) + '\n')
print('\n'.join(L))
