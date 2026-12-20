// Hockey regulation-time goals model (Hockey Tracker, NBA-53). Version hockey-poisson-v0.
//
// Each team has an attack and a defence rating; the home side gets a home-ice bonus.
//   home goals in 60 min ~ Poisson(exp(mu + home + att[home] - def[away]))
//   away goals in 60 min ~ Poisson(exp(mu + att[away] - def[home]))
// Fitted by weighted maximum likelihood (older games count less: half-life in days),
// with a small ridge penalty that pulls ratings towards 0 (league average) so teams
// with few games stay sensible. Only regulation goals are used, because Betano and
// bwin.pt settle both the 1X2 winner and the total goals on regular time.
//
// The model is untested until the walk-forward backtest (NBA-53) and tracking show
// otherwise. It never produces picks.

export const MODEL_VERSION = 'hockey-poisson-v0';

const DAY_MS = 86_400_000;

/** Regulation goals from a final score and how the game was decided.
 *  Overtime is sudden death and a shootout adds one goal to the winner, so a game
 *  decided after 60 minutes was tied at min(home, away) after regulation. */
export function regulationScore(game) {
  const { homeGoals: h, awayGoals: a, decidedIn } = game;
  // Sources with period scores (Czech Extraliga) give the 60-minute score directly.
  if (Number.isInteger(game.regHome) && Number.isInteger(game.regAway) && decidedIn) return { home: game.regHome, away: game.regAway };
  if (!Number.isInteger(h) || !Number.isInteger(a)) return null;
  if (decidedIn === 'REG') return { home: h, away: a };
  if (decidedIn === 'OT' || decidedIn === 'SO') {
    if (Math.abs(h - a) !== 1) return null; // contradictory record: fail closed
    const m = Math.min(h, a);
    return { home: m, away: m };
  }
  return null;
}

/**
 * Fit the model on finished games played strictly before `asOf` (ms).
 * games: [{ home, away, startMs, homeGoals, awayGoals, decidedIn }]
 */
/** NHL settings chosen by the backtest (NBA-53, tuning seasons 2023-24 + 2024-25). */
export const NHL_V1 = { version: 'hockey-nhl-v1', halfLifeDays: 250, ridge: 15, xgWeight: 0.5, b2b: 0.1 };
/** European leagues. hockey-eu-v1 (NBA-64, owner 20 Dec): team ratings move total goals only
 *  half as much (the full effect was overconfident at the extremes in the 2022-2026 backtest).
 *  hockey-eu-v2 (NBA-62, 20 Dec): old games keep their weight longer (half-life 250 days
 *  instead of 90). Of 25 settings tried on 2022-23 to 2024-25, it was the best shared one and
 *  it also beat the old setting on 2025-26 onwards; per-league settings did not hold up.
 *  hockey-eu-v3 (NBA-63, 20 Dec): the draw chance varied too much from game to game (the real
 *  draw rate hardly depends on the matchup); draws are pulled together with
 *  draw' = sigmoid(a + b · logit(draw)), tuned on 2022-23 to 2024-25, better on 2025-26 onwards. */
export const EU_V1 = { version: 'hockey-eu-v3', halfLifeDays: 250, ridge: 40, totalsTeamEffect: 0.5, drawRecal: { a: -0.5, b: 0.6 } };

export function fitModel(games, asOf, { halfLifeDays = 90, ridge = 40, iterations = 300, xgWeight = 0, version = MODEL_VERSION } = {}) {
  const rows = [];
  for (const g of games) {
    if (!(g.startMs < asOf)) continue;
    const r = regulationScore(g);
    if (!r) continue;
    const w = Math.pow(0.5, (asOf - g.startMs) / DAY_MS / halfLifeDays);
    // Fit targets: regulation goals, or a mix with expected goals when xgWeight > 0.
    const useXg = xgWeight > 0 && Number.isFinite(g.xgHome) && Number.isFinite(g.xgAway);
    rows.push({ h: g.home, a: g.away, hg: r.home, ag: r.away, w,
      yh: useXg ? (1 - xgWeight) * r.home + xgWeight * g.xgHome : r.home,
      ya: useXg ? (1 - xgWeight) * r.away + xgWeight * g.xgAway : r.away });
  }
  const teams = [...new Set(rows.flatMap((r) => [r.h, r.a]))].sort();
  const att = Object.fromEntries(teams.map((t) => [t, 0]));
  const def = Object.fromEntries(teams.map((t) => [t, 0]));
  let wSum = 0, gSum = 0, hgSum = 0, agSum = 0;
  for (const r of rows) { wSum += r.w; gSum += r.w * (r.yh + r.ya); hgSum += r.w * r.yh; agSum += r.w * r.ya; }
  if (rows.length < 20 || wSum === 0) return { ok: false, reason: 'too few finished games', games: rows.length };
  let mu = Math.log(Math.max(gSum / (2 * wSum), 0.1));
  let home = Math.log(Math.max(hgSum, 1e-6) / Math.max(agSum, 1e-6));

  // Newton steps per parameter (coordinate ascent); the log-likelihood is concave.
  for (let it = 0; it < iterations; it++) {
    let maxStep = 0;
    const step = (grad, hess) => { const s = grad / hess; maxStep = Math.max(maxStep, Math.abs(s)); return s; };
    // mu and home
    {
      let g1 = 0, h1 = 0, g2 = 0, h2 = 0;
      for (const r of rows) {
        const lh = Math.exp(mu + home + att[r.h] - def[r.a]);
        const la = Math.exp(mu + att[r.a] - def[r.h]);
        g1 += r.w * (r.yh - lh + r.ya - la); h1 += r.w * (lh + la);
        g2 += r.w * (r.yh - lh); h2 += r.w * lh;
      }
      mu += step(g1, h1);
      home += step(g2 - 0.5 * home, h2 + 0.5);
    }
    for (const t of teams) {
      let ga = -ridge * att[t], ha = ridge, gd = -ridge * def[t], hd = ridge;
      for (const r of rows) {
        if (r.h === t) {
          const lh = Math.exp(mu + home + att[t] - def[r.a]);
          const la = Math.exp(mu + att[r.a] - def[t]);
          ga += r.w * (r.yh - lh); ha += r.w * lh;
          gd += -r.w * (r.ya - la); hd += r.w * la;
        } else if (r.a === t) {
          const la = Math.exp(mu + att[t] - def[r.h]);
          const lh = Math.exp(mu + home + att[r.h] - def[t]);
          ga += r.w * (r.ya - la); ha += r.w * la;
          gd += -r.w * (r.yh - lh); hd += r.w * lh;
        }
      }
      att[t] += step(ga, ha);
      def[t] += step(gd, hd);
    }
    // keep ratings centred so mu stays the league average
    const ma = teams.reduce((s, t) => s + att[t], 0) / teams.length;
    const md = teams.reduce((s, t) => s + def[t], 0) / teams.length;
    for (const t of teams) { att[t] -= ma; def[t] -= md; }
    mu += ma - md;
    if (maxStep < 1e-7) break;
  }
  const model = { ok: true, version, mu, home, att, def, teams, games: rows.length, asOf, drawFactor: 1 };
  // Regulation draws are more common in hockey than two independent Poisson counts say
  // (late-game play when tied). Scale the draw so that, on the training games, the
  // average predicted draw equals the weighted share of draws actually seen.
  let seen = 0, predicted = 0;
  for (const r of rows) {
    seen += r.w * (r.hg === r.ag ? 1 : 0);
    predicted += r.w * predictGame(model, r.h, r.a).regulation.draw;
  }
  model.drawFactor = Math.min(1.6, Math.max(0.8, seen / predicted));
  return model;
}

function poissonPmf(lambda, max) {
  const p = new Array(max + 1);
  p[0] = Math.exp(-lambda);
  for (let k = 1; k <= max; k++) p[k] = p[k - 1] * lambda / k;
  return p;
}

/** Regulation-time probabilities for one game. Returns null for an unknown team. */
/** adjust: shifts in log goals, e.g. back-to-back { home: -0.1, away: +0.1 }. */
export function predictGame(model, homeTeam, awayTeam, totalLines = [4.5, 5.5, 6.5], adjust = { home: 0, away: 0 }) {
  if (!model?.ok || !(homeTeam in model.att) || !(awayTeam in model.att)) return null;
  const lh = Math.exp(model.mu + model.home + model.att[homeTeam] - model.def[awayTeam] + (adjust.home ?? 0));
  const la = Math.exp(model.mu + model.att[awayTeam] - model.def[homeTeam] + (adjust.away ?? 0));
  const N = 15;
  const ph = poissonPmf(lh, N), pa = poissonPmf(la, N);
  // Total goals: optionally with a weaker team effect (model.totalsTeamEffect, 1 = full).
  const ts = Number.isFinite(model.totalsTeamEffect) ? model.totalsTeamEffect : 1;
  const tph = ts === 1 ? ph : poissonPmf(Math.exp(model.mu + model.home + ts * (model.att[homeTeam] - model.def[awayTeam]) + (adjust.home ?? 0)), N);
  const tpa = ts === 1 ? pa : poissonPmf(Math.exp(model.mu + ts * (model.att[awayTeam] - model.def[homeTeam]) + (adjust.away ?? 0)), N);
  let home = 0, draw = 0, away = 0; // eslint-disable-line prefer-const
  const totals = new Array(2 * N + 1).fill(0);
  for (let i = 0; i <= N; i++) for (let j = 0; j <= N; j++) {
    const p = ph[i] * pa[j];
    if (i > j) home += p; else if (i === j) draw += p; else away += p;
    totals[i + j] += ts === 1 ? p : tph[i] * tpa[j];
  }
  // Draw adjustment (see fitModel); home and away share the rest in proportion.
  const f = model.drawFactor ?? 1;
  const z = home + draw + away;
  draw = Math.min(0.6, (draw / z) * f);
  const rest = (home + away) / z;
  home = (home / z) / rest * (1 - draw);
  away = (away / z) / rest * (1 - draw);
  // Optional draw recalibration (model.drawRecal, European leagues); home and away keep their ratio.
  if (model.drawRecal) {
    const { a, b } = model.drawRecal;
    const d0 = draw / (home + draw + away);
    const d1 = 1 / (1 + Math.exp(-(a + b * Math.log(d0 / (1 - d0)))));
    const r = (1 - d1) / (home + away);
    home *= r; away *= r; draw = d1;
  }
  const s = home + draw + away;
  const over = {};
  for (const line of totalLines) {
    let o = 0;
    for (let k = Math.ceil(line); k < totals.length; k++) o += totals[k];
    over[line] = o / s;
  }
  return {
    expectedGoals: { home: lh, away: la, total: lh + la },
    regulation: { home: home / s, draw: draw / s, away: away / s },
    over,
  };
}
