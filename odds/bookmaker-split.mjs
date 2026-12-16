// The official board split by bookmaker period, for the 24 Dec review (NBA-40, rule change of
// 16 Dec 2026). Pooled data still decides; each period is shown with the same method and can
// only veto a pooled answer (see NBA-40). Reporting only: nothing here changes a board.
//
// Q1  pooled 10+ point disagreement bands (morning board, settled lines): model said (M),
//     bookmaker said (B), cut-off halfway, and what happened (H) with a 95% range clustered by
//     player-game.
// Q2  value at the margin-free closing price, morning-board highlights, 95% range.
// Q3  stacks: players with 3+ settled highlights on one closing board; how often all their
//     lines went the same way (independent coin flips: about 25%).

import { clusteredMean, periodOf, PERIODS } from './shadow-race.mjs';

export const REVIEW_WINDOW = { from: '2026-12-11', to: '2026-12-23' };
export const VETO_MIN_PLAYER_GAMES = 50;

const noVigOver = l => (1 / l.over) / (1 / l.over + 1 / l.under);
const decided = l => l.result === 'win' || l.result === 'loss';

export function q1(morningLines) {
  const lines = morningLines.filter(l => decided(l) && Number.isFinite(l.modelPOver) && l.over > 1 && l.under > 1).map(l => {
    const model = l.side === 'over' ? l.modelPOver : 1 - l.modelPOver;
    const book = l.side === 'over' ? noVigOver(l) : 1 - noVigOver(l);
    return { ...l, model, book, gap: model - book, won: l.result === 'win' ? 1 : 0 };
  }).filter(l => l.gap >= 0.10);
  if (!lines.length) return { lines: 0, playerGames: 0 };
  const mean = f => lines.reduce((s, l) => s + f(l), 0) / lines.length;
  const M = mean(l => l.model);
  const B = mean(l => l.book);
  const H = clusteredMean(lines, l => l.won);
  const cutOff = (M + B) / 2;
  const verdict = H.low === null ? 'unclear' : H.low > cutOff ? 'above' : H.high < cutOff ? 'below' : 'unclear';
  return { lines: lines.length, playerGames: H.clusters, M, B, cutOff, H, verdict };
}

export function q2(morningHighlights) {
  const clv = clusteredMean(morningHighlights.filter(l => Number.isFinite(l.clv)), l => l.clv);
  const verdict = clv.high === null ? 'unclear' : clv.high < 0 ? 'no edge visible' : 'range reaches 0 or above';
  return { clv, playerGames: new Set(morningHighlights.map(l => `${l.playerId}|${l.fixtureId}`)).size, verdict };
}

export function q3(closingHighlights) {
  const groups = new Map();
  for (const l of closingHighlights.filter(decided)) {
    const k = `${l.day}|${l.playerId}|${l.fixtureId}`;
    groups.set(k, [...(groups.get(k) ?? []), l.result]);
  }
  const stacks = [...groups.values()].filter(r => r.length >= 3);
  const same = stacks.filter(r => r.every(x => x === r[0])).length;
  return { stacks: stacks.length, allSameWay: same, share: stacks.length ? same / stacks.length : null };
}

// `settled`: the official settled lines (morning lines and closing-only highlights), each with `day`.
// `bookmakerOfDay`: slate day -> the frozen board's own bookmaker, when it recorded one.
export function bookmakerSplit(settled, bookmakerOfDay = {}) {
  const inWindow = settled.filter(l => l.day >= REVIEW_WINDOW.from && l.day <= REVIEW_WINDOW.to);
  const groupOf = l => periodOf(l.day, bookmakerOfDay[l.day] ?? null);
  const part = (label, id, lines) => ({
    label, id, days: [...new Set(lines.map(l => l.day))].sort(),
    q1: q1(lines.filter(l => !l.closingOnly)),
    q2: q2(lines.filter(l => !l.closingOnly && l.highlight)),
    q3: q3(lines.filter(l => l.closingOnly))
  });
  const rows = [part('Pooled (decides)', 'pooled', inWindow)];
  for (const id of [...new Set(inWindow.map(groupOf))].sort()) {
    rows.push(part(PERIODS.find(p => p.id === id)?.label ?? id, id, inWindow.filter(l => groupOf(l) === id)));
  }
  return { window: REVIEW_WINDOW, rows };
}

const pc = v => (v === null || v === undefined || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
const signed = v => (v === null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(100 * v).toFixed(1)}%`);

export function formatBookmakerSplit({ window, rows }) {
  const out = [`## Official board by bookmaker (24 Dec review window: ${window.from} to ${window.to})`, '',
    'NBA-40 rule change of 16 Dec: pooled data decides. A period with at least ' + VETO_MIN_PLAYER_GAMES +
    ' player-games can only veto: if its 95% range lies entirely on the other side of the cut-off, the answer becomes "no change; review again on 7 Jan". Smaller periods are information only.', '',
    '| Data | Days | Q1 lines (player-games) | Model said | Bookmaker said | Cut-off | Happened (95%) | Q1 reading | Q2 value at close, highlights (95%) | Q2 reading | Q3 stacks all same way |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- | ---: |'];
  for (const r of rows) {
    const a = r.q1;
    const happened = a.lines ? `${pc(a.H.mean)} (${pc(a.H.low)} to ${pc(a.H.high)})` : '–';
    const q1Reading = a.lines ? `${a.verdict === 'above' ? 'clearly above' : a.verdict === 'below' ? 'clearly below' : 'not clear'}${r.id !== 'pooled' && a.playerGames < VETO_MIN_PLAYER_GAMES ? ' (info only: < ' + VETO_MIN_PLAYER_GAMES + ' player-games)' : ''}` : '–';
    const c = r.q2.clv;
    const q2Value = c.n ? `${signed(c.mean)} (${signed(c.low)} to ${signed(c.high)}; ${c.n} lines)` : '–';
    out.push(`| ${r.label} | ${r.days.length} | ${a.lines} (${a.playerGames}) | ${pc(a.M)} | ${pc(a.B)} | ${pc(a.cutOff)} | ${happened} | ${q1Reading} | ${q2Value} | ${c.n ? r.q2.verdict : '–'} | ${r.q3.stacks ? `${r.q3.allSameWay} of ${r.q3.stacks} (${pc(r.q3.share)})` : '–'} |`);
  }
  out.push('', 'The 150 player-game minimum and every other NBA-40 rule apply to the pooled row. This table reports; the review applies the rules.', '');
  return out.join('\n');
}
