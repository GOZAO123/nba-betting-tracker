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

export function mountResearchWorkflow(root, { analyzeMock, reviewMock, genuineReplay = false } = {}) {
  const get = name => root.querySelector('[data-rw="' + name + '"]');
  const status = get('status');
  const actionButtons = [get('analyze'), get('review')];
  const summary = get('summary');
  const results = get('results');
  const scenario = get('scenario');
  let forecast;
  let busy = false;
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
  function showBackendReview(review) {
    if (review?.datasetKind !== 'synthetic' || !Array.isArray(review.items) ||
        !['empty', 'waiting', 'ok', 'partial', 'unresolved'].includes(review.status)) throw new Error('Invalid mock review');
    const evaluation = review.evaluation.scheduleOnly;
    const descriptions = {
      empty: 'No completed games to review.',
      waiting: 'No review is due yet. Preserved forecasts are waiting for completion or refreshed evidence.',
      partial: 'Partial synthetic review. Some work remains pending.',
      unresolved: 'Completed-game evidence is unresolved or unavailable.',
      ok: 'Synthetic review complete. Errors are descriptive.'
    };
    status.textContent = descriptions[review.status];
    if (review.status === 'empty') return;
    summary.textContent = 'Newly reconciled: ' + review.newlyReconciled + ' · Already reviewed: ' + review.alreadyReviewed +
      ' · Unresolved this review: ' + review.unresolved +
      (review.pending.dueRemaining ? ' · Due forecasts remain' : '') +
      (review.pending.waiting ? ' · Future or deferred forecasts waiting' : '') +
      (review.pending.discoveryPending ? ' · Older forecast discovery pending' : '') +
      (review.budgetExhausted ? ' · Processing budget reached' : '') +
      ' · Bounded evaluation (this batch and up to 12 recent outcomes) · Games: ' + evaluation.distinctGames +
      ' · Players: ' + evaluation.distinctPlayers + ' · Eligible markets: ' + evaluation.eligibleMarkets +
      ' · Timing-qualified: ' + review.evaluation.timingQualified.forecasts +
      ' · Synthetic schedule-only results, subject to reporting floors';
    for (const item of review.items) {
      results.append(card(item.playerLabel ?? 'Synthetic forecast', [
        (item.fixtureId ?? item.forecastId) + ' · ' + item.status.replaceAll('_', ' ') +
          (item.persisted ? '' : ' · Awaiting review')
      ], item.markets.map(row => {
        const scores = Object.entries(row.scores ?? {}).filter(([, score]) => score).map(([id, score]) =>
          id + ' Brier ' + number(score.brier) + ' / log loss ' +
          (score.logLossStatus === 'infinite' ? 'Infinite' : number(score.logLoss))).join(' · ');
        return row.market + ' · Projection ' + number(row.projection) + ' · Actual ' + number(row.actual.value) +
          ' · Signed error ' + number(row.error) + ' · Absolute error ' + number(row.absoluteError) +
          ' · Synthetic line ' + row.line + (scores ? ' · ' + scores : '');
      }), 'Forecast versus actual'));
    }
    const summaries = Object.entries(evaluation.markets).filter(([, value]) => value.point.pairedCount > 0).map(([market, value]) => {
      const point = value.point;
      return market + ' · n=' + point.pairedCount + ' · MAE ' + number(point.mae) + ' · RMSE ' + number(point.rmse) +
        ' · Mean signed error ' + number(point.meanSignedError) + ' · ' + point.status.replaceAll('_', ' ');
    });
    if (summaries.length) results.append(card('Descriptive projection errors', [], summaries, 'Market summaries'));
  }
  function showGenuine(data, view) {
    if (data?.datasetKind !== 'genuine' || data.mode !== 'retained-replay') throw new Error('Invalid genuine replay response');
    if (view === 'analysis') {
      status.textContent = 'Retained genuine forecast replay. This action preserves the original forecast.';
      for (const forecast of data.forecasts) {
        results.append(card('Retained forecast', [formatLisbon(forecast.startAt), 'Schedule-only · Original probabilities are uncalibrated'],
          forecast.markets.map(row => row.market + ' · Projection ' + number(row.projection)), 'Original projections'));
      }
      return;
    }
    const descriptive = data.evaluation?.scheduleOnlyDescriptive;
    status.textContent = data.status === 'empty' ? 'No retained completed games to review.'
      : data.status === 'partial' ? 'Retained genuine review has pending evidence.'
      : 'Retained genuine review. Results are schedule-only and descriptive.';
    summary.textContent = 'Newly recorded: ' + data.newlyReconciled + ' · Already reviewed: ' + data.alreadyReviewed +
      (data.pending?.dueRemaining ? ' · Due forecasts remain' : '') + (data.pending?.waiting ? ' · Waiting forecasts remain' : '') +
      ' · Distinct games in bounded sample: ' + (descriptive?.distinctGames ?? 0);
    for (const [market, metrics] of Object.entries(descriptive?.byEvidenceStatus?.played?.markets ?? {})) {
      const projection = metrics.point.models.M3;
      results.append(card(market, ['MAE ' + number(projection.mae) + ' · RMSE ' + number(projection.rmse)],
        metrics.errors.map(row => 'Signed error ' + number(row.byModel.M3?.signed)), 'Descriptive projection errors'));
    }
  }
  async function run(view) {
    if (busy) return;
    busy = true;
    for (const button of actionButtons) button.disabled = true;
    scenario.disabled = true;
    root.setAttribute('aria-busy', 'true');
    status.removeAttribute('data-error');
    status.textContent = genuineReplay ? 'Checking retained genuine evidence…' : view === 'analysis' ? (analyzeMock ? 'Waiting for the local mock backend…' : 'Calculating synthetic projections…')
      : 'Reviewing synthetic results…';
    summary.textContent = '';
    results.replaceChildren();
    get('scenario-control').hidden = true;
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      if (genuineReplay) {
        showGenuine(await (view === 'analysis' ? analyzeMock() : reviewMock()), view);
        return;
      }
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
        status.textContent = analyzeMock ? 'Mock backend preserved a synthetic forecast in the local emulator. Probabilities are uncalibrated.'
          : 'Synthetic analysis complete. Probabilities are experimental and uncalibrated.';
      } else if (reviewMock) showBackendReview(await reviewMock());
      else showReview();
    } catch (error) {
      status.setAttribute('data-error', '');
      const code = error?.code?.replace(/^functions\//, '');
      status.textContent = genuineReplay ? (code === 'failed-precondition'
      ? 'Retained genuine replay is disabled. Live acquisition is unavailable.'
      : 'Retained genuine replay could not complete.') : (view === 'review' && reviewMock && code === 'failed-precondition'
      ? 'The mock backend is disabled for completed-game review.'
      : (analyzeMock || reviewMock) && Object.hasOwn(mockErrors, code) ? mockErrors[code] : null) ??
        'The synthetic workflow could not complete. Try the action again.';
    } finally {
      busy = false;
      root.removeAttribute('aria-busy');
      for (const button of actionButtons) button.disabled = false;
      if (analyzeMock && !reviewMock) actionButtons[1].disabled = true;
      scenario.disabled = Boolean(analyzeMock || reviewMock);
    }
  }
  actionButtons[0].addEventListener('click', () => run('analysis'));
  actionButtons[1].addEventListener('click', () => run('review'));
  if (!analyzeMock && !reviewMock) scenario.addEventListener('change', () => run('review'));
  else {
    scenario.disabled = true;
    get('scenario-control').hidden = true;
  }
  for (const button of actionButtons) button.disabled = false;
  if (analyzeMock) {
    actionButtons[1].disabled = !reviewMock;
    status.textContent = genuineReplay ? 'Retained genuine evidence preview · Live acquisition disabled.' : 'Local mock backend preview.';
  } else status.textContent = 'Run a synthetic analysis to begin.';
}
