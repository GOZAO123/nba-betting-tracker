// Shadow boards and the disagreement table (NBA-35). Tracking only: they never change the
// official board, its highlights, the app or the tracking summary.
//
// A shadow board is a fixed alternative rule applied to the SAME frozen lines as the official
// board (same snapshot, same model chances, same prices, same exclusions). Because the inputs
// are frozen before tip-off and the rule is fixed in code from `since`, days from `since` on
// are prospective. Earlier days are shown separately as hindsight.
//
// Shadow D (fixed 11 Dec 2026): the calibration check (docs/calibration-2026-12-11.md) found the
// model about 2.5–3 points too optimistic on overs this season. D lowers the model's P(over) by
// 3 points, keeps the 50/50 mix with Betano's margin-free price and the +3% value bar, and,
// like the board, highlights at most one line per player, game and market, never for a role
// change or an uncertain injury status.

export const UNCERTAIN = new Set(['doubtful', 'questionable', 'day-to-day']);

export const SHADOWS = [
  { id: 'D', label: 'Shadow D: over drift corrected (model P(over) −3 pts)', since: '2026-12-11',
    overShift: 0.03, modelWeight: 0.5, minValue: 0.03 },
  // NBA-40 review, 24 Dec 2026 (owner): the board is research only from this slate. R keeps the
  // old board rule going as tracking; V10 is the "+10% value" slice the owner asked about, which
  // looked good on 11–23 Dec but can only be judged going forward. Both reviewed on 7 Jan.
  { id: 'R', label: 'Shadow R: former board rule (best-v2, value +3%)', since: '2026-12-24',
    overShift: 0, modelWeight: 0.5, minValue: 0.03 },
  { id: 'V10', label: 'Shadow V10: value +10% (best-v2)', since: '2026-12-24',
    overShift: 0, modelWeight: 0.5, minValue: 0.10 }
];

const noVigOver = l => (1 / l.over) / (1 / l.over + 1 / l.under);

// The highlighted lines of one rule on one frozen board. Returns copies with the rule's side,
// value and chance; `side` replaces the official side so settleLine() settles the shadow's bet.
export function shadowHighlights(lines, rule) {
  const scored = [];
  for (const l of lines) {
    if (!Number.isFinite(l.modelPOver) || !(l.over > 1) || !(l.under > 1)) continue;
    if (l.roleChange || UNCERTAIN.has(l.injuryStatus)) continue;
    const model = Math.min(0.999, Math.max(0.001, l.modelPOver - rule.overShift));
    const pOver = rule.modelWeight * model + (1 - rule.modelWeight) * noVigOver(l);
    const evOver = pOver * l.over - 1;
    const evUnder = (1 - pOver) * l.under - 1;
    const best = evOver >= evUnder ? { side: 'over', value: evOver } : { side: 'under', value: evUnder };
    if (best.value < rule.minValue) continue;
    scored.push({ ...l, officialSide: l.side, officialHighlight: l.highlight === true, side: best.side, value: best.value, pOver, shadow: rule.id });
  }
  scored.sort((a, b) => b.value - a.value);
  const taken = new Set();
  return scored.filter(l => {
    const key = `${l.playerId}|${l.fixtureId}|${l.market}`;
    if (taken.has(key)) return false;
    taken.add(key);
    return true;
  });
}

// Plain results summary for a list of settled lines (1 unit per line).
export function resultSummary(list) {
  const decided = list.filter(l => l.result === 'win' || l.result === 'loss');
  const wins = decided.filter(l => l.result === 'win').length;
  const profit = decided.reduce((s, l) => s + l.profit, 0);
  const clv = list.filter(l => Number.isFinite(l.clv));
  return {
    lines: list.length, settled: decided.length, wins, voids: list.filter(l => l.result === 'void').length,
    pending: list.filter(l => l.result === 'pending').length, profit, roi: decided.length ? profit / decided.length : null,
    winRate: decided.length ? wins / decided.length : null,
    expectedWinRate: decided.length ? decided.reduce((s, l) => s + (l.side === 'over' ? l.pOver : 1 - l.pOver), 0) / decided.length : null,
    clv: clv.length ? clv.reduce((s, l) => s + l.clv, 0) / clv.length : null, withClosing: clv.length,
    playerGames: new Set(decided.map(l => `${l.playerId}|${l.fixtureId}`)).size,
    alsoOfficial: list.filter(l => l.officialHighlight && l.officialSide === l.side).length
  };
}

// Disagreement table: on every settled morning line, the model's chance for the board's side
// minus Betano's margin-free chance, in bands, with how often that side won.
export const GAP_BANDS = [[-1, 0, 'below 0'], [0, 0.10, '0–10 pts'], [0.10, 0.20, '10–20 pts'], [0.20, 0.30, '20–30 pts'], [0.30, 2, '30+ pts']];
export function disagreementTable(morningLines) {
  const rows = [];
  const decided = morningLines.filter(l => (l.result === 'win' || l.result === 'loss') && Number.isFinite(l.modelPOver) && l.over > 1 && l.under > 1);
  for (const [lo, hi, label] of GAP_BANDS) {
    const sub = decided.filter(l => {
      const model = l.side === 'over' ? l.modelPOver : 1 - l.modelPOver;
      const betano = l.side === 'over' ? noVigOver(l) : 1 - noVigOver(l);
      const gap = model - betano;
      return gap >= lo && gap < hi;
    });
    if (!sub.length) continue;
    const mean = f => sub.reduce((s, l) => s + f(l), 0) / sub.length;
    rows.push({
      band: label, lines: sub.length, playerGames: new Set(sub.map(l => `${l.playerId}|${l.fixtureId}`)).size,
      model: mean(l => (l.side === 'over' ? l.modelPOver : 1 - l.modelPOver)),
      betano: mean(l => (l.side === 'over' ? noVigOver(l) : 1 - noVigOver(l))),
      happened: mean(l => (l.result === 'win' ? 1 : 0)),
      roi: mean(l => l.profit)
    });
  }
  return rows;
}

const pc = v => (v === null || !Number.isFinite(v) ? '–' : `${(100 * v).toFixed(1)}%`);
const signed = v => (v === null || !Number.isFinite(v) ? '–' : `${v >= 0 ? '+' : '−'}${Math.abs(100 * v).toFixed(1)}%`);
const units = v => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}u`;

export function formatShadowReport({ official, shadows, disagreement }) {
  const out = ['## Shadow boards (tracking only, never shown as picks)', '',
    'Fixed alternative rules on the same frozen lines as the official board. Only days from each rule\'s start date count (prospective).', '',
    '| Board | Days | Highlights | Won / lost | Void | Expected | Happened | Profit | Per 1u | Value at close | Same pick as official |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'];
  const row = (label, days, s) => out.push(`| ${label} | ${days} | ${s.lines} | ${s.wins} / ${s.settled - s.wins} | ${s.voids} | ${pc(s.expectedWinRate)} | ${pc(s.winRate)} | ${units(s.profit)} | ${signed(s.roi)} | ${signed(s.clv)} | ${s.alsoOfficial} |`);
  for (const sh of shadows) {
    // From the 24 Dec review the official board has no highlights; skip its empty rows.
    if (!official[sh.id].morning.lines && !official[sh.id].closing.lines) {
      row(`${sh.label}, morning`, sh.days.length, sh.morning);
      row(`${sh.label}, closing`, sh.days.length, sh.closing);
      continue;
    }
    row(`Official, morning (same days as ${sh.id})`, sh.days.length, official[sh.id].morning);
    row(`${sh.label}, morning`, sh.days.length, sh.morning);
    row(`Official, closing (same days as ${sh.id})`, sh.days.length, official[sh.id].closing);
    row(`${sh.label}, closing`, sh.days.length, sh.closing);
  }
  out.push('', '## Disagreement table (morning board, all settled lines)', '',
    'Model chance minus Betano\'s margin-free chance for the board\'s side. If the model knows something Betano doesn\'t, "Happened" should sit nearer "Model" than "Betano".', '',
    '| Disagreement | Lines | Player-games | Model said | Betano said | Happened | Per 1u |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const r of disagreement) out.push(`| ${r.band} | ${r.lines} | ${r.playerGames} | ${pc(r.model)} | ${pc(r.betano)} | ${pc(r.happened)} | ${signed(r.roi)} |`);
  out.push('');
  return out.join('\n');
}
