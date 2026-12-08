// The best model as a saved, reusable object (NBA-18).
//
// Recipe (validated: docs/final-holdout-results-2026-12-08.md):
//   tuned M3 (grid-searched recent-form weights)
//   + teammate absences + opponent correction, fitted for the median miss
//   + empirical over/under probabilities.
// fitBestModel() fits all of it on one completed season. forecastUpcoming() applies it to a
// game that hasn't been played, using only the store's earlier games.

import { runBacktest, MARKETS } from '../history/backtest.mjs';
import { buildTeamContext, ROTATION_MINUTES, WINDOW } from '../history/team-context.mjs';
import { buildGameContext, MIN_GAMES, GROUPS } from '../history/game-context.mjs';
import { playerHistory, forecastCutoff } from '../history/feature-export.mjs';
import { dot } from '../history/absence-study.mjs';
import { projectM3, leastAbsoluteDeviations, itemsFor, correctionVector, tuneWeights, CURRENT } from '../history/tuning-study.mjs';
import { fitEmpirical, empiricalOver } from '../history/probability-study.mjs';
import { buildPlayerStatisticalFeatures } from '../player-statistical-features.mjs';
import { projectPlayerMarkets } from '../player-projection.mjs';

export const MODEL_VERSION = 'best-v2';

// Two correction variants. 'withAbsences' needs tonight's injury report (who is out);
// 'noInjuryInfo' is fitted without absence terms, for when that information isn't known.
// Using the absence variant with "nobody out" is biased low, because in the fit seasons a
// usual rotation player was missing in most games.
const noInjuryVector = (item, market, forecast) => [1, forecast, ...GROUPS.opponent.terms(item.game, market, forecast)];
const VECTORS = { withAbsences: correctionVector, noInjuryInfo: noInjuryVector };

export function fitBestModel(store, { fitSeason }) {
  const backtest = runBacktest(store, { targetSeasons: [fitSeason], keepRows: true });
  const teamContext = buildTeamContext(store);
  const gameContext = buildGameContext(store);
  const fit = Object.fromEntries(MARKETS.map(market => [market,
    itemsFor(backtest.rows, teamContext, gameContext, market, fitSeason)]));
  const tuned = tuneWeights(fit);
  const markets = {};
  for (const market of MARKETS) {
    const config = { ...CURRENT, minutesWeight: tuned.minutesWeight, rateWeight: tuned.rateWeights[market] };
    const base = item => projectM3(item.inputs, market, config);
    const items = fit[market];
    const variants = {};
    for (const [name, vector] of Object.entries(VECTORS)) {
      const coefficients = leastAbsoluteDeviations(
        items.map(item => vector(item, market, base(item))),
        items.map(item => item.actual - base(item)));
      const pairs = items.map(item => ({
        m: Math.max(0, base(item) + dot(coefficients, vector(item, market, base(item)))),
        actual: item.actual
      }));
      variants[name] = { coefficients, empirical: fitEmpirical(pairs) };
    }
    markets[market] = { rateWeight: tuned.rateWeights[market], variants, fitCount: items.length };
  }
  return {
    schemaVersion: 1, modelVersion: MODEL_VERSION, fitSeason, fittedAt: new Date().toISOString(),
    minutesWeight: tuned.minutesWeight, clamps: { min: CURRENT.minMultiplier, max: CURRENT.maxMultiplier },
    markets
  };
}

const STATS = ['minutes', 'pts', 'reb', 'ast', 'fg3m'];
const zero = () => Object.fromEntries(STATS.map(stat => [stat, 0]));

// Context for an upcoming game, from earlier games only. Absences only count when the
// caller passes tonight's absent players (from an injury report).
export function upcomingContext(store, { playerId, teamId, opponentId, gameDate, absentPlayerIds = [] }) {
  const seasonStart = store.db.prepare(`SELECT MAX(season_start_year) AS s FROM game
    WHERE season_type = 'Regular Season' AND game_date < ?`).get(gameDate).s;
  const teamGames = store.db.prepare(`SELECT g.game_id FROM game g JOIN player_game pg USING(game_id)
    WHERE pg.team_id = ? AND g.season_type = 'Regular Season' AND g.season_start_year = ? AND g.game_date < ?
    GROUP BY g.game_id ORDER BY g.game_date DESC LIMIT ?`).all(teamId, seasonStart, gameDate, WINDOW).map(r => r.game_id);
  const usual = new Map();
  if (teamGames.length) {
    const rows = store.db.prepare(`SELECT player_id, minutes, pts, reb, ast, fg3m FROM player_game
      WHERE team_id = ? AND minutes > 0 AND game_id IN (${teamGames.map(() => '?').join(',')})`).all(teamId, ...teamGames);
    for (const row of rows) {
      const entry = usual.get(row.player_id) ?? { played: 0, sums: zero() };
      entry.played++;
      for (const stat of STATS) entry.sums[stat] += row[stat] ?? 0;
      usual.set(row.player_id, entry);
    }
  }
  const missing = zero();
  for (const id of absentPlayerIds) {
    const entry = usual.get(id);
    if (!entry || id === playerId || entry.sums.minutes / teamGames.length < ROTATION_MINUTES) continue;
    for (const stat of STATS) missing[stat] += entry.sums[stat] / entry.played;
  }
  const own = usual.get(playerId);
  const ctx = {
    missing, returning: zero(),
    ownRecentMinutes: own && teamGames.length ? own.sums.minutes / teamGames.length : 0,
    absentCount: absentPlayerIds.length
  };

  // Opponent: stats allowed per game this season vs league average per team-game.
  const totals = store.db.prepare(`SELECT pg.team_id, COUNT(DISTINCT pg.game_id) games,
      SUM(pg.pts) pts, SUM(pg.reb) reb, SUM(pg.ast) ast, SUM(pg.fg3m) fg3m
    FROM player_game pg JOIN game g USING(game_id)
    WHERE g.season_type = 'Regular Season' AND g.season_start_year = ? AND g.game_date < ?
    GROUP BY pg.team_id`).all(seasonStart, gameDate);
  const league = totals.reduce((acc, t) => ({ games: acc.games + t.games, pts: acc.pts + t.pts, reb: acc.reb + t.reb,
    ast: acc.ast + t.ast, fg3m: acc.fg3m + t.fg3m }), { games: 0, pts: 0, reb: 0, ast: 0, fg3m: 0 });
  // What the opponent allowed = what its opponents scored in its games.
  const allowed = store.db.prepare(`SELECT COUNT(DISTINCT pg.game_id) games, SUM(pg.pts) pts, SUM(pg.reb) reb,
      SUM(pg.ast) ast, SUM(pg.fg3m) fg3m
    FROM player_game pg JOIN game g USING(game_id)
    WHERE pg.opponent_team_id = ? AND g.season_type = 'Regular Season' AND g.season_start_year = ? AND g.game_date < ?`)
    .get(opponentId ?? -1, seasonStart, gameDate);
  const ratio = stat => opponentId && allowed.games >= MIN_GAMES && league.games
    ? (allowed[stat] / allowed.games) / (league[stat] / league.games) : 1;
  const game = { opponentAllowed: { pts: ratio('pts'), reb: ratio('reb'), ast: ratio('ast'), fg3m: ratio('fg3m') },
    opponentGames: allowed.games };
  return { ctx, game, seasonStart };
}

// Median forecast and P(over line) for one player, market and upcoming game.
export function forecastUpcoming(store, model, { playerId, teamId, opponentId, gameDate, absentPlayerIds = null }) {
  const variant = Array.isArray(absentPlayerIds) ? 'withAbsences' : 'noInjuryInfo';
  const history = playerHistory(store, playerId);
  const cutoff = forecastCutoff(gameDate);
  const { ctx, game, seasonStart } = upcomingContext(store, { playerId, teamId, opponentId, gameDate, absentPlayerIds: absentPlayerIds ?? [] });
  const season = (seasonStart ?? Number(gameDate.slice(0, 4))) + 1;
  const profile = buildPlayerStatisticalFeatures({
    appearances: history.appearances, cutoff, athleteId: history.athleteId, season
  });
  const projection = projectPlayerMarkets(profile);
  const inputs = {
    minutesRecent: projection.minutes.recent.value, minutesPreceding: projection.minutes.preceding.value,
    rates: Object.fromEntries(MARKETS.map(market => [market, {
      recent: projection.markets[market].recentProductionPerMinute.value,
      preceding: projection.markets[market].precedingProductionPerMinute.value
    }]))
  };
  const item = { ctx, game };
  // Role change: M3 caps projected minutes at +/-20% of the longer-term level. When the cap
  // binds, the player's minutes have moved a lot (new starter, back from injury, demoted) and
  // the forecast can't be trusted.
  const { minutesRecent: mr, minutesPreceding: mp } = inputs;
  const blended = Number.isFinite(mr) && Number.isFinite(mp) ? mp + model.minutesWeight * (mr - mp) : null;
  const roleChange = blended !== null && (blended > model.clamps.max * mp || blended < model.clamps.min * mp);
  const lastGame = history.games.filter(g => g.cutoff < cutoff).at(-1)?.gameDate ?? null;
  const out = { playerId, variant, roleChange, minutesRecent: mr, minutesPreceding: mp, lastGame, gamesBefore: profile.dataQuality.acceptedAppearances, opponentGames: game.opponentGames,
    absentTeammates: ctx.absentCount, markets: {} };
  for (const market of MARKETS) {
    const m = model.markets[market];
    const config = { ...CURRENT, minutesWeight: model.minutesWeight, rateWeight: m.rateWeight };
    const base = projection.markets[market].eligible ? projectM3(inputs, market, config) : null;
    if (base === null) { out.markets[market] = { forecast: null, reasons: projection.markets[market].reasons }; continue; }
    const v = m.variants[variant];
    const forecast = Math.max(0, base + dot(v.coefficients, VECTORS[variant](item, market, base)));
    out.markets[market] = { forecast, base, pOver: line => empiricalOver(v.empirical, forecast, line) };
  }
  return out;
}
