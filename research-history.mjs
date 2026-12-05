import { summarizeMarket } from './chronological-evaluation-metrics.mjs';
import { scoreProbability, summarizeProbabilityStratum } from './probability-evaluation-metrics.mjs';
import { formatLisbon } from './research-center-report.mjs';

const markets = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const projectionIds = ['M0', 'M1', 'M3'];
const probabilityIds = ['P0', 'P1', 'P2'];
const lineTypes = ['half_point', 'integer'];
const thresholds = { minPairs: 20, minGroupPairs: 20, minPlayers: 2, minTeams: 2 };
const outcomeLabels = { played: 'Played', dnp: 'DNP', pending: 'Pending' };
const fixture = 'Demo Comets vs Demo Drift';
const day = 86400000;
const initialStart = Date.UTC(2026, 9, 25, 20);

// Frozen, fictional inputs for display and scoring validation. No model is fitted here.
const marketSamples = {
  PTS: [[20, 19.5, 18, 19, 21], [18, 18, 20, null, 18]],
  REB: [[6, 5.5, 5, 6, 7], [5, 5.5, 7, null, 5]],
  AST: [[4, 3.5, 3, 4, 5], [3, 3, 5, null, 3]],
  '3PT': [[2, 1.5, 1, 2, 3], [1, 1, 3, null, 1]]
};
const combinedMarkets = {
  PR: { components: ['PTS', 'REB'], lines: [25.5, 23] },
  PA: { components: ['PTS', 'AST'], lines: [23.5, 21] },
  RA: { components: ['REB', 'AST'], lines: [9.5, 8] },
  PRA: { components: ['PTS', 'REB', 'AST'], lines: [29.5, 26] }
};
// The joint-market probabilities are fixed demonstration inputs, independent of marginal probabilities.
const probabilities = [
  [{ over: 0.6, under: 0.4, push: 0 }, { over: 0.75, under: 0.25, push: 0 }, null],
  [{ over: 0.3, under: 0.5, push: 0.2 }, null, { over: 0.2, under: 0.3, push: 0.5 }]
];

function sumComponents(components, sample, field) {
  const values = components.map(component => marketSamples[component][sample][field]);
  return values.some(value => value === null) ? null : values.reduce((total, value) => total + value, 0);
}

export function syntheticHistory() {
  return ['played', 'played', 'dnp', 'pending'].map((status, index) => {
    const startAt = initialStart + index * 2 * day;
    const target = { eventId: 'demo-history-' + index, athleteId: 'demo-orbit', teamId: 'demo-comets' };
    const sample = index % 2;
    return {
      datasetKind: 'synthetic', evidenceMode: 'synthetic_history', timing: 'unverified', target,
      status, startAt, generatedAt: startAt - 4 * 3600000, player: 'Jordan Orbit', fixture,
      markets: Object.fromEntries(markets.map(market => {
        const combined = combinedMarkets[market];
        const [actual, line, ...estimates] = combined
          ? [sumComponents(combined.components, sample, 0), combined.lines[sample],
            ...projectionIds.map((_, i) => sumComponents(combined.components, sample, i + 2))]
          : marketSamples[market][sample];
        const estimatesByProbability = sample === 1 && market === 'REB'
          ? [{ over: 0.4, under: 0.6, push: 0 }, null, { over: 0.2, under: 0.8, push: 0 }] : probabilities[sample];
        return [market, {
          actual: status === 'played' ? actual : null, line,
          projections: Object.fromEntries(projectionIds.map((id, i) => [id, estimates[i]])),
          probabilities: Object.fromEntries(probabilityIds.map((id, i) => [id, estimatesByProbability[i] && { ...estimatesByProbability[i] }]))
        }];
      }))
    };
  });
}

function comparisonSamples(rows, ids, eligible) {
  return ids.flatMap((left, i) => ids.slice(i + 1).map(right => {
    const a = rows.filter(row => eligible(row, left));
    const b = rows.filter(row => eligible(row, right));
    const shared = a.filter(row => eligible(row, right)).length;
    return { left, right, shared, matched: shared > 0 && shared === a.length && shared === b.length,
      available: a.length > 0 && b.length > 0 };
  }));
}

export function evaluateSyntheticHistory(history, market) {
  if (!markets.includes(market) || !Array.isArray(history)) throw new Error('Invalid synthetic evaluation input');
  const unique = new Map();
  for (const record of history) {
    if (record?.datasetKind !== 'synthetic' || record.evidenceMode !== 'synthetic_history' ||
        record.timing !== 'unverified' || !Object.hasOwn(outcomeLabels, record.status) ||
        !record.target?.eventId || !record.target.athleteId || !record.target.teamId) {
      throw new Error('Unsupported evidence population');
    }
    const key = JSON.stringify([record.target.eventId, record.target.athleteId]);
    if (unique.has(key) && JSON.stringify(unique.get(key)) !== JSON.stringify(record)) {
      throw new Error('Conflicting duplicate player-game');
    }
    unique.set(key, record);
  }
  const records = [...unique.values()];
  const rows = records.filter(record => record.status === 'played').map(({ target, markets: values }) => {
    const { actual, line, projections, probabilities } = values?.[market] ?? {};
    if (!Number.isFinite(actual) || !Number.isFinite(line) || !Number.isInteger(line * 2)) throw new Error('Invalid played observation');
    const lineType = Number.isInteger(line) ? 'integer' : 'half_point';
    const category = actual > line ? 'over' : actual < line ? 'under' : 'push';
    const forecast = Object.fromEntries(projectionIds.map(id => {
      const value = projections?.[id];
      if (value !== null && !Number.isFinite(value)) throw new Error('Invalid model projection');
      return [id, { value, reasons: value === null ? ['missing_model'] : [] }];
    }));
    const prob = Object.fromEntries(probabilityIds.map(id => {
      const value = probabilities?.[id];
      if (value !== null && (!value || !['over', 'under', 'push'].every(side =>
        Number.isFinite(value[side]) && value[side] >= 0 && value[side] <= 1) ||
        Math.abs(value.over + value.under + value.push - 1) > 1e-8 ||
        (lineType === 'half_point' && value.push !== 0))) throw new Error('Invalid model probabilities');
      return [id, { probabilities: value, reasons: value === null ? ['missing_model'] : [] }];
    }));
    return {
      target, forecast, lineType, observationId: JSON.stringify([target.eventId, target.athleteId, market]),
      lineStatus: 'eligible', archiveCoverageStatus: 'unknown', actual: { value: actual, status: 'eligible', category },
      forecasts: prob, scores: Object.fromEntries(probabilityIds.map(id => [id, prob[id].probabilities === null
        ? null : scoreProbability(prob[id].probabilities, category, lineType)]))
    };
  });
  const pointRows = rows.map(row => ({ ...row, forecasts: row.forecast }));
  const dnp = records.filter(record => record.status === 'dnp').length;
  return {
    records,
    counts: { preserved: records.length, pending: records.length - rows.length - dnp, completed: rows.length + dnp,
      played: rows.length, scored: rows.filter(row => projectionIds.some(id => row.forecast[id].value !== null) ||
        probabilityIds.some(id => row.scores[id] !== null)).length, dnp, other: 0,
      qualified: 0, unverified: rows.length, unique: records.length },
    point: summarizeMarket(pointRows, projectionIds, thresholds),
    pointSamples: comparisonSamples(rows, projectionIds, (row, id) => row.forecast[id].value !== null),
    probability: Object.fromEntries(lineTypes.map(type => {
      const stratum = rows.filter(row => row.lineType === type);
      return [type, { metrics: summarizeProbabilityStratum(stratum, probabilityIds, thresholds, type),
        samples: comparisonSamples(stratum, probabilityIds, (row, id) => row.scores[id] !== null) }];
    }))
  };
}

const number = value => Number.isFinite(value) ? value.toFixed(3) : 'Unavailable';
const sampleText = pairs => pairs.map(({ left, right, matched, available, shared }) =>
  left + ' / ' + right + ' · ' + (available ? (matched ? 'Matched' : 'Different') + ' samples, shared n=' + shared : 'Comparison unavailable')
).join(' · ');
const counters = {
  preserved: 'Preserved forecasts', pending: 'Pending forecasts', completed: 'Completed evaluations',
  played: 'Played observations', scored: 'Scored observations', dnp: 'DNP evaluations',
  other: 'Other unscored evaluations', qualified: 'Timing-qualified played', unverified: 'Timing-unverified played',
  unique: 'Unique player-games'
};

export function mountResearchHistory(root, { retained } = {}) {
  const doc = root.ownerDocument;
  const get = name => root.querySelector('[data-rh="' + name + '"]');
  const field = get('market');
  const status = get('status');
  const history = retained ? null : syntheticHistory();
  const element = (tag, text, className) => {
    const node = doc.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  function renderTable(heading, columns, rows, note) {
    const card = element('div', '', 'rc-card rh-metrics');
    const table = element('table');
    table.append(element('caption', heading));
    const head = element('thead');
    const titles = element('tr');
    for (const column of columns) {
      const th = element('th', column);
      th.scope = 'col';
      titles.append(th);
    }
    head.append(titles);
    const body = element('tbody');
    for (const [model, ...values] of rows) {
      const tr = element('tr');
      const th = element('th', model);
      th.scope = 'row';
      tr.append(th, ...values.map(value => {
        if (value !== 'Unavailable') return element('td', String(value));
        const cell = element('td', '—');
        cell.setAttribute('aria-label', 'Unavailable');
        return cell;
      }));
      body.append(tr);
    }
    table.append(head, body);
    card.append(table, element('p', note, 'muted'));
    return card;
  }
  function drawHistory(records) {
    get('history').replaceChildren(...records.filter(record => !status.value || record.status === status.value).map(record => {
      const item = element('li');
      const reason = { played: 'Synthetic final statistics', dnp: 'Synthetic DNP', pending: 'Awaiting synthetic completion' }[record.status];
      item.append(element('strong', record.player + ' · ' + record.fixture),
        element('p', outcomeLabels[record.status] + ' · ' + reason + ' · ' + record.target.eventId),
        element('p', 'Simulated forecast ' + formatLisbon(record.generatedAt) + ' · Scheduled start ' + formatLisbon(record.startAt)));
      return item;
    }));
  }
  function draw() {
    const evaluation = history ? evaluateSyntheticHistory(history, field.value) : null;
    const counts = evaluation?.counts ?? { preserved: 1, pending: 1, completed: 0, played: 0, scored: 0,
      dnp: 0, other: 0, qualified: 0, unverified: 0, unique: 1 };
    get('counts').textContent = Object.entries(counters).map(([id, label]) => label + ': ' + (counts[id] ?? 'Unavailable')).join(' · ') +
      ' · Validated betting recommendations: 0';
    const market = field.value;
    const empty = 'Performance unavailable. No eligible completed evaluation in this snapshot.';
    const emptyEligibleCount = retained ? 0 : 'Unavailable';
    const point = renderTable(market + ' model projections', ['Model', 'Eligible n', 'MAE', 'RMSE', 'Mean signed error'],
      projectionIds.map(id => {
        const m = evaluation?.point.models[id];
        return [id, m?.pairedCount ?? emptyEligibleCount, number(m?.mae), number(m?.rmse), number(m?.meanSignedError)];
      }), evaluation ? sampleText(evaluation.pointSamples) : empty);
    const probability = lineTypes.map(type => {
      const group = evaluation?.probability[type];
      const card = renderTable(market + (type === 'integer' ? ' integer-line probabilities' : ' half-point probabilities'),
        ['Model', 'Eligible n', 'Brier', 'Log loss'], probabilityIds.map(id => {
          const m = group?.metrics.models[id];
          return [id, m?.pairedEvaluationCount ?? emptyEligibleCount, number(m?.scores.brier),
            m?.scores.exactLogLoss.status === 'infinite' ? 'Infinite' : number(m?.scores.exactLogLoss.mean)];
        }), group ? sampleText(group.samples) : empty);
      const details = element('details');
      details.append(element('summary', 'Calibration bins'));
      const bins = group && probabilityIds.flatMap(id => Object.entries(group.metrics.models[id].reliability)
        .flatMap(([side, list]) => list.filter(bin => bin.count).map(bin => id + ' · ' + side + ' · n=' + bin.count +
          ' · Bin ' + bin.from.toFixed(1) + '–' + bin.until.toFixed(1) + ' · Mean forecast ' + number(bin.averageProbability) + ' · Observed frequency ' + number(bin.observedFrequency) +
          (bin.interpretable ? '' : ' · Below reliability floor'))));
      for (const bin of bins?.length ? bins : ['Unavailable']) details.append(element('p', bin));
      card.append(details);
      return card;
    });
    get('metrics').replaceChildren(point, ...probability);
  }
  for (const market of markets) {
    const option = element('option', market);
    option.value = market;
    field.append(option);
  }
  get('scope').textContent = retained ? 'Genuine retained snapshot · One preserved forecast · Big Balls · Schedule-only'
    : 'Fixed synthetic performance sample · Four fictional player-games · Timing unverified';
  get('limitations').textContent = retained ? 'Completed-game statistics are unavailable. Historical reports are separate. — means unavailable.'
    : 'Correlated markets share player-games. Small samples and sparse calibration bins are for demonstration. ' +
      'Integer lines score over, under and push. Half-point lines use binary Brier. Historical reports are separate. — means unavailable.';
  get('retained-history').hidden = !retained;
  get('status-filter').hidden = Boolean(retained);
  get('filter-scope').hidden = Boolean(retained);
  get('history').hidden = Boolean(retained);
  field.addEventListener('change', draw);
  if (history) {
    drawHistory(history);
    status.addEventListener('change', () => drawHistory(history));
  }
  draw();
  root.hidden = false;
}
