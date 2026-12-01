import { createSyntheticResearchDemo } from './research-center-demo.mjs';
import { formatLisbon } from './research-center-report.mjs';
import { scoreProbability } from './probability-evaluation-metrics.mjs';

const PTS = 19, REB = 6, AST = 3;
const actuals = { PTS, REB, AST, '3PT': 2, PR: PTS + REB, PA: PTS + AST, RA: REB + AST, PRA: PTS + REB + AST };
const scenarios = { played: 'Played', dnp: 'Did not play', unresolved: 'Unresolved participation' };
const number = value => Number.isFinite(value) ? value.toFixed(2) : 'Unavailable';
const percent = value => Number.isFinite(value) ? (value * 100).toFixed(1) + '%' : 'Unavailable';

export function formatDisagreement(value) {
  return Number.isFinite(value) ? (value * 100).toFixed(1) + ' pp' : 'Unavailable';
}

export function createWorkflowForecast() {
  const report = createSyntheticResearchDemo({ workflow: true });
  const rows = report.groups.flatMap(group => group.observations);
  if (report.datasetKind !== 'synthetic' || rows.length !== 8 ||
      rows.some(row => row.line?.kind !== 'synthetic_research')) throw new Error('Invalid synthetic forecast');
  return { datasetKind: report.datasetKind, rows };
}

export function reviewWorkflowForecast(forecast, scenario) {
  if (forecast?.datasetKind !== 'synthetic' || !Object.hasOwn(scenarios, scenario)) throw new Error('Invalid synthetic review');
  const played = scenario === 'played';
  return {
    status: scenarios[scenario], completedFixtures: 1,
    resolvedPlayerObservations: Number(scenario !== 'unresolved'), unresolvedParticipation: Number(scenario === 'unresolved'),
    scoredObservations: Number(played), timingQualified: 0, timingUnverifiedScored: Number(played),
    markets: played ? forecast.rows.map(row => {
      const actual = actuals[row.market];
      const line = row.line.value;
      const outcome = actual > line ? 'over' : actual < line ? 'under' : 'push';
      const projection = row.pointProjection.projection;
      return { market: row.market, projection, actual, error: projection === null ? null : projection - actual,
        scores: Object.entries(row.probabilities).map(([id, model]) => [id, model.eligible
          ? scoreProbability(model.probabilities, outcome, Number.isInteger(line) ? 'integer' : 'half_point') : null]) };
    }) : []
  };
}

const mockErrors = {
  unauthenticated: 'Sign in to the local emulator first.',
  'permission-denied': 'The local backend requires the verified demo owner.',
  'resource-exhausted': 'The local mock request or storage allowance is exhausted.',
  'failed-precondition': 'The mock backend is disabled or the pregame window has closed.',
  unavailable: 'The local mock backend is unavailable.',
  'deadline-exceeded': 'The local mock backend timed out.'
};

export function mountResearchWorkflow(root, { analyzeMock } = {}) {
  const get = name => root.querySelector('[data-rw="' + name + '"]');
  const status = get('status');
  const actionButtons = [get('analyze'), get('review')];
  const summary = get('summary');
  const results = get('results');
  const scenario = get('scenario');
  let forecast;
  const element = (tag, text, className) => {
    const node = root.ownerDocument.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const card = (name, facts, details, detailTitle) => {
    const node = element('article', '', 'rc-card');
    node.append(element('h4', name), ...facts.map(text => element('p', text)));
    if (details.length) {
      const disclosure = element('details', '', 'rc-detail');
      disclosure.append(element('summary', detailTitle), ...details.map(text => element('p', text)));
      node.append(disclosure);
    }
    return node;
  };
  function showForecast() {
    const { rows, fixture, playerLabel } = forecast;
    summary.textContent = (playerLabel ?? rows[0].playerLabel) + ' · ' + (fixture?.label ?? 'Demo Comets vs Demo Drift') + ' · ' +
      formatLisbon(rows[0].target.startAt) + ' · Conditional on playing';
    if (fixture) summary.textContent += ' · ' + fixture.id + ' · Timing unverified · Mock fixture observed ' +
      formatLisbon(forecast.freshness.fixtureObservedAt) + ' · Mock history checked ' + formatLisbon(forecast.freshness.historyObservedAt);
    results.append(...rows.map(row => card(row.market, [
      'Projection ' + number(row.pointProjection.projection) + ' · Synthetic line ' + row.line.value,
      'History n=' + row.history.validSampleSize + ' · Historical SD ' + number(row.history.sampleStandardDeviation),
      'Over model disagreement ' + formatDisagreement(row.disagreement?.over)
    ], Object.entries(row.probabilities).map(([id, model]) => model.eligible
      ? id + ' · Over ' + percent(model.probabilities.over) + ' · Under ' + percent(model.probabilities.under) +
        ' · Push ' + percent(model.probabilities.push)
      : id + ' · Unavailable'), 'Experimental probabilities')));
  }
  function showReview() {
    if (!forecast) {
      status.textContent = 'No completed observations. Run the synthetic analysis first.';
      return;
    }
    get('scenario-control').hidden = false;
    const review = reviewWorkflowForecast(forecast, scenario.value);
    summary.textContent = forecast.rows[0].playerLabel + ' · Demo Comets vs Demo Drift · ' + review.status +
      ' · Completed fixtures: ' + review.completedFixtures + ' · Resolved player observations: ' + review.resolvedPlayerObservations +
      ' · Unresolved participation: ' + review.unresolvedParticipation + ' · Scored observations: ' + review.scoredObservations +
      ' · Timing-qualified: ' + review.timingQualified + ' · Timing-unverified scored: ' + review.timingUnverifiedScored;
    results.append(...review.markets.map(row => card(row.market, [
      'Original ' + number(row.projection) + ' · Actual ' + row.actual,
      'Signed error ' + number(row.error) + ' · Absolute error ' + number(row.error === null ? null : Math.abs(row.error))
    ], row.scores.map(([id, score]) => id + ' · Brier ' + number(score?.brier) +
      ' · Log loss ' + (score?.logLossStatus === 'infinite' ? 'Infinite' : number(score?.logLoss))),
    'Probability scores at synthetic line')));
    status.textContent = review.scoredObservations ? 'Synthetic review complete. Errors are descriptive.'
      : review.unresolvedParticipation ? 'Synthetic fixture complete. Player participation is unresolved and unscored.'
      : 'Synthetic review complete. DNP is resolved and unscored.';
  }
  async function run(view) {
    for (const button of actionButtons) button.disabled = true;
    scenario.disabled = true;
    root.setAttribute('aria-busy', 'true');
    status.removeAttribute('data-error');
    status.textContent = view === 'analysis' ? (analyzeMock ? 'Waiting for the local mock backend…' : 'Calculating synthetic projections…')
      : 'Reviewing synthetic results…';
    summary.textContent = '';
    results.replaceChildren();
    get('scenario-control').hidden = true;
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      if (view === 'analysis') {
        if (analyzeMock) {
          forecast = null;
          const data = await analyzeMock();
          if (data?.datasetKind !== 'synthetic') throw new Error('Invalid mock response');
          if (data.status === 'empty' || data.status === 'insufficient') {
            status.textContent = data.status === 'empty' ? 'No eligible mock fixture is available.' : 'Insufficient eligible mock history.';
            return;
          }
          if (data.status !== 'ok' || data.timing !== 'schedule_only' || data.participation !== 'conditional_on_playing' ||
              !Array.isArray(data.rows) || data.rows.length !== 8 ||
              data.rows.some(row => row.datasetKind !== 'synthetic' || row.line?.kind !== 'synthetic_research')) {
            throw new Error('Invalid mock forecast');
          }
          forecast = data;
        } else forecast = createWorkflowForecast();
        showForecast();
        status.textContent = analyzeMock ? 'Mock backend preserved a synthetic forecast in local memory. Probabilities are uncalibrated.'
          : 'Synthetic analysis complete. Probabilities are experimental and uncalibrated.';
      } else showReview();
    } catch (error) {
      status.setAttribute('data-error', '');
      const code = error?.code?.replace(/^functions\//, '');
      status.textContent = (analyzeMock && Object.hasOwn(mockErrors, code) ? mockErrors[code] : null) ??
        'The synthetic workflow could not complete. Try the action again.';
    } finally {
      root.removeAttribute('aria-busy');
      for (const button of actionButtons) button.disabled = false;
      if (analyzeMock) actionButtons[1].disabled = true;
      scenario.disabled = false;
    }
  }
  actionButtons[0].addEventListener('click', () => run('analysis'));
  actionButtons[1].addEventListener('click', () => run('review'));
  scenario.addEventListener('change', () => run('review'));
  for (const button of actionButtons) button.disabled = false;
  if (analyzeMock) {
    actionButtons[1].disabled = true;
    status.textContent = 'Local mock backend preview. Completed-game review remains available in the local synthetic demo.';
  } else status.textContent = 'Run a synthetic analysis to begin.';
}
