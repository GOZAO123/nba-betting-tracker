import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseLeagueGameLog } from '../history/nba-stats-gamelog.mjs';
import { openBoxScoreStore } from '../history/box-score-store.mjs';
import { negativeBinomialOver, fitNegativeBinomialSize, fitNormalScale, fitEmpirical, empiricalOver, centreLine,
  probabilityStudy, formatProbabilityStudy, METHODS } from '../history/probability-study.mjs';
import { poissonProbabilities } from '../market-count-distributions.mjs';
import { season, payload, bytes } from './fixtures/synthetic-league-game-log.mjs';

test('centre line is the half point at or just above the whole forecast', () => {
  assert.equal(centreLine(21.3), 21.5);
  assert.equal(centreLine(21.9), 21.5);
  assert.equal(centreLine(0.2), 0.5);
});

test('negative binomial P(over) matches a direct sum and approaches Poisson for a large size', () => {
  // mean 4, size 2: p = 2/6. P(X <= 3) by direct pmf sum.
  const p = 2 / 6;
  const pmf = [p ** 2];
  for (let k = 0; k < 3; k++) pmf.push(pmf[k] * ((k + 2) / (k + 1)) * (1 - p));
  const direct = 1 - pmf.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(negativeBinomialOver(4, 2, 3.5) - direct) < 1e-12);
  const poisson = poissonProbabilities(4, 3.5, 1e-300).over;
  assert.ok(Math.abs(negativeBinomialOver(4, 1e7, 3.5) - poisson) < 1e-5);
  assert.equal(negativeBinomialOver(0, 2, 0.5), 0);
});

test('size fit prefers small sizes for overdispersed data and large ones for Poisson-like data', () => {
  const wide = Array.from({ length: 400 }, (_, i) => ({ mu: 10, actual: i % 2 ? 2 : 18 }));
  const tight = Array.from({ length: 400 }, (_, i) => ({ mu: 10, actual: 8 + (i % 5) }));
  assert.ok(fitNegativeBinomialSize(wide) < 5);
  assert.ok(fitNegativeBinomialSize(tight) > 50);
});

test('normal scale and empirical buckets are fitted from the misses', () => {
  const pairs = Array.from({ length: 100 }, (_, i) => ({ m: 10, actual: i % 2 ? 7 : 13 }));
  assert.ok(Math.abs(fitNormalScale(pairs) - 0.9) < 1e-12);     // 9 / 10
  const buckets = fitEmpirical(pairs);
  // Half of the actuals (13) are above a 10.5 line, half (7) below.
  assert.ok(Math.abs(empiricalOver(buckets, 10, 10.5) - 0.5) < 0.05);
  assert.ok(empiricalOver(buckets, 10, 13.5) < 0.05);
  assert.ok(empiricalOver(buckets, 10, 6.5) > 0.95);
});

test('the probability study scores every method on the test season only', () => {
  const dir = mkdtempSync(join(tmpdir(), 'nba-prob-'));
  try {
    const s = openBoxScoreStore(join(dir, 'h.sqlite'));
    for (const [start, seasonId] of [['2096-10-20', '22096'], ['2097-10-20', '22097'], ['2098-10-20', '22098'], ['2099-10-20', '22099']]) {
      const lines = season({ games: 30, start }).map(row => ({ ...row, SEASON_ID: seasonId,
        GAME_ID: '00' + seasonId.slice(3) + row.GAME_ID.slice(4) }));
      const data = payload(lines);
      s.importGameLog({ parsed: parseLeagueGameLog(data), raw: bytes(data), source: 'test', fetchedAt: '2100-01-01T00:00:00Z' });
    }
    const study = probabilityStudy(s, { fitSeason: 2098, testSeason: 2099 });
    s.close();
    assert.equal(study.holdoutSeason, 2100);
    for (const method of METHODS) {
      const r = study.markets.PTS.methods[method];
      assert.ok(r.brier >= 0 && r.brier <= 1, method);
      assert.ok(r.byOffset[0].n > 0);
    }
    assert.match(formatProbabilityStudy(study), /empirical Brier/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
