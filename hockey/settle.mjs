// Settlement of one frozen hockey forecast on the 60-minute score. Fails closed.
import { regulationScore } from './poisson-model.mjs';

export function settle(forecast, game) {
  if (!game) return { state: 'pending' };
  if (game.status === 'other') return { state: 'void' };
  if (game.status !== 'final') return { state: 'pending' };
  const r = regulationScore(game);
  if (!r) return { state: 'void' };
  const outcome = r.home > r.away ? 'home' : r.home === r.away ? 'draw' : 'away';
  const total = r.home + r.away;
  const score = (probs) => ({
    logLoss: -Math.log(Math.max(probs[outcome], 1e-12)),
    brier: ['home', 'draw', 'away'].reduce((s, k) => s + (probs[k] - (k === outcome ? 1 : 0)) ** 2, 0),
  });
  return { state: 'settled', regulation: r, outcome, total, model: score(forecast.regulation), baseline: score(forecast.baseline.regulation) };
}
