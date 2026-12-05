import { createSyntheticResearchDemo } from './research-center-demo.mjs';
import { formatLisbon } from './research-center-report.mjs';
import { scoreProbability } from './probability-evaluation-metrics.mjs';
import { mountResearchHistory } from './research-history.mjs';

const PTS = 19, REB = 6, AST = 3;
const actuals = { PTS, REB, AST, '3PT': 2, PR: PTS + REB, PA: PTS + AST, RA: REB + AST, PRA: PTS + REB + AST };
const scenarios = { played: 'Played', dnp: 'Did not play', unresolved: 'Unresolved participation', unavailable: 'Unavailable statistics', identity: 'Identity mismatch' };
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
  return { datasetKind: report.datasetKind, executedAt: Date.now(), rows };
}

export function reviewWorkflowForecast(forecast, scenario) {
  if (forecast?.datasetKind !== 'synthetic' || !Object.hasOwn(scenarios, scenario)) throw new Error('Invalid synthetic review');
  const played = scenario === 'played';
  return {
    status: scenarios[scenario], completedFixtures: 1,
    resolvedPlayerObservations: Number(played || scenario === 'dnp'), unresolvedParticipation: Number(scenario === 'unresolved'),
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

const marketIds = ['PTS', 'REB', 'AST', '3PT', 'PR', 'PA', 'RA', 'PRA'];
const projectionIds = ['M0', 'M1', 'M3'];
const probabilityIds = ['P0', 'P1', 'P2'];
const probabilitySides = ['over', 'under', 'push'];
const scalar = value => value === null || Number.isFinite(value);

export function validateRetainedSnapshot(data) {
  if (data?.datasetKind !== 'genuine' || data.mode !== 'retained-snapshot' || data.status !== 'pending' ||
      data.completionEvidence !== 'unavailable' || !/^snapshot-[a-f0-9]{32}$/.test(data.snapshot) ||
      !/^[a-f0-9]{64}$/.test(data.forecastSha256) || typeof data.playerLabel !== 'string' ||
      ![data.fixture?.home, data.fixture?.away].every(name => typeof name === 'string' && name.trim()) ||
      !/^[a-f0-9]{64}$/.test(data.fixture?.evidenceSha256) ||
      !Number.isFinite(data.generatedAt) || !Number.isFinite(data.startAt) || data.generatedAt >= data.startAt ||
      !Array.isArray(data.markets) || data.markets.length !== marketIds.length ||
      !marketIds.every(id => data.markets.filter(row => row?.market === id).length === 1) ||
      !data.markets.every(row => scalar(row.line) && projectionIds.every(id => scalar(row.projections?.[id])) &&
        probabilityIds.every(id => {
          const model = row.probabilities?.[id];
          return model === null || (model && probabilitySides.every(side => Number.isFinite(model[side]) &&
            model[side] >= 0 && model[side] <= 1) &&
            Math.abs(probabilitySides.reduce((sum, side) => sum + model[side], 0) - 1) < 1e-8);
        }))) {
    throw new Error('Invalid retained forecast snapshot');
  }
  return data;
}

export function reviewOverview(data) {
  if (data.datasetKind === 'synthetic' && Array.isArray(data.items)) {
    const records = new Map(data.items.filter(item => item.forecastId && item.status !== 'invalid_forecast')
      .map(item => [item.forecastId, item]));
    const completed = [...records.values()].filter(item => item.persisted === true).length;
    return { preserved: records.size, pending: records.size - completed, completed,
      scope: 'Forecasts in this review response' };
  }
  if (data.datasetKind === 'genuine' && data.mode === 'retained-replay') {
    const fingerprints = data.outcomeFingerprints;
    const complete = Array.isArray(fingerprints) && fingerprints.every(hash => /^[a-f0-9]{64}$/.test(hash));
    return { completed: complete ? new Set(fingerprints).size : undefined, scope: 'Bounded retained replay review' };
  }
  throw new Error('Unsupported review overview');
}

export function mountResearchWorkflow(root, { analyzeMock, reviewMock, genuineReplay = false, readSnapshot } = {}) {
  const get = name => root.querySelector('[data-rw="' + name + '"]');
  const status = get('status');
  const actionButtons = [get('analyze'), get('review')];
  const summary = get('summary');
  const results = get('results');
  const forecasts = get('forecasts');
  const dashboard = get('dashboard');
  const scenario = get('scenario');
  const overview = get('overview');
  const history = get('history');
  const local = !analyzeMock && !reviewMock;
  if (genuineReplay || readSnapshot) {
    get('title').textContent = 'Genuine retained evidence';
    get('mode').textContent = readSnapshot
      ? 'Read-only commissioning snapshot · Big Balls · Live acquisition disabled'
      : 'Local emulator replay · Big Balls · Live acquisition disabled';
  } else if (local) {
    get('title').textContent = 'Interactive synthetic session';
    get('mode').textContent = 'Forecast counts cover this interactive session. The fixed performance sample below has its own counts.';
  }
  if (readSnapshot) {
    actionButtons[0].textContent = 'Reload Preserved Forecast';
    actionButtons[1].textContent = 'Review Retained Evidence';
  } else if (genuineReplay) {
    actionButtons[0].textContent = 'Replay Preserved Forecast';
    actionButtons[1].textContent = 'Review Retained Replay';
  }
  let forecast;
  let displayedForecast;
  let busy = false;
  const element = (tag, text, className) => {
    const node = root.ownerDocument.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const card = (name, facts, details, detailTitle) => {
    const node = element('article', '', 'rc-card');
    if (marketIds.includes(name)) node.dataset.market = name;
    node.append(element('h4', name), ...facts.map(text => element('p', text)));
    if (details.length) {
      const disclosure = element('details', '', 'rc-detail');
      disclosure.append(element('summary', detailTitle), ...details.map(text => element('p', text)));
      node.append(disclosure);
    }
    return node;
  };
  function setOverview(preserved, pending, completed, scope) {
    overview.textContent = (scope ? scope + ' · ' : '') +
      'Preserved forecasts: ' + (preserved ?? 'Unavailable') + ' · Pending forecasts: ' + (pending ?? 'Unavailable') +
      ' · Completed evaluations: ' + (completed ?? 'Unavailable');
  }
  function showReviewOverview(data) {
    const { preserved, pending, completed, scope } = reviewOverview(data);
    setOverview(preserved, pending, completed, scope);
  }
  function showHistory(snapshot) {
    const details = [snapshot.status, ...snapshot.details, snapshot.provenance];
    history.replaceChildren(card(snapshot.playerLabel, details, snapshot.fingerprint ? [snapshot.fingerprint] : [],
      'Forecast SHA-256'));
  }
  function showSnapshot(data, view) {
    setOverview(1, 1, 0);

    status.textContent = view === 'analysis' ? 'Original forecast loaded from retained evidence.'
      : 'Completed-game statistics unavailable in this snapshot. Forecast remains pending and unscored.';
    const key = 'snapshot:' + data.forecastSha256;
    if (displayedForecast === key) return;
    showHistory({ playerLabel: data.playerLabel, status: 'Pending · Completed-game statistics unavailable',
      details: [data.fixture.away + ' @ ' + data.fixture.home, 'Forecast generated ' + formatLisbon(data.generatedAt),
        'Scheduled start ' + formatLisbon(data.startAt)],
      provenance: 'Big Balls · ' + data.snapshot + ' · Schedule-only', fingerprint: data.forecastSha256 });
    summary.textContent = 'Conditional on playing · Experimental probabilities are uncalibrated';
    forecasts.replaceChildren(...data.markets.map(row => card(row.market, [
      'Model projections · ' + projectionIds.map(id => id + ' ' + number(row.projections[id])).join(' · '),
      'Experimental research line · ' + (row.line ?? 'Unavailable')
    ], probabilityIds.map(id => row.probabilities[id]
      ? id + ' · Over ' + percent(row.probabilities[id].over) + ' · Under ' + percent(row.probabilities[id].under) +
        ' · Push ' + percent(row.probabilities[id].push)
      : id + ' · Unavailable'), 'Experimental probabilities')));
    displayedForecast = key;
    if (dashboard) mountResearchHistory(dashboard, { retained: true });
  }
  function showForecast() {
    const { rows, fixture, playerLabel } = forecast;
    summary.textContent = (playerLabel ?? rows[0].playerLabel) + ' · ' + (fixture?.label ?? 'Demo Comets vs Demo Drift') + ' · ' +
      formatLisbon(rows[0].target.startAt) + ' · Conditional on playing';
    if (fixture) summary.textContent += ' · ' + fixture.id + ' · Timing unverified · Mock fixture observed ' +
      formatLisbon(forecast.freshness.fixtureObservedAt) + ' · Mock history checked ' + formatLisbon(forecast.freshness.historyObservedAt);
    const key = fixture ? 'mock:' + forecast.id : 'demo:' + rows[0].observationId + ':' + rows[0].target.cutoff;
    if (displayedForecast === key) return;
    forecasts.replaceChildren(...rows.map(row => card(row.market, [
      'Model projections · M0 ' + number(row.history.mean ?? row.pointProjection.longerTermBaseline?.mean) +
        ' · M1 Unavailable · M3 ' + number(row.pointProjection.projection) + ' · Synthetic line ' + row.line.value,
      'History n=' + row.history.validSampleSize + ' · Historical SD ' + number(row.history.sampleStandardDeviation),
      'Over model disagreement ' + formatDisagreement(row.disagreement?.over)
    ], Object.entries(row.probabilities).map(([id, model]) => model.eligible
      ? id + ' · Over ' + percent(model.probabilities.over) + ' · Under ' + percent(model.probabilities.under) +
        ' · Push ' + percent(model.probabilities.push)
      : id + ' · Unavailable'), 'Experimental probabilities')));
    displayedForecast = key;
  }
  function showReview() {
    if (!forecast) {
      status.textContent = 'No completed observations. Run the synthetic analysis first.';
      return;
    }
    get('scenario-control').hidden = false;
    const review = reviewWorkflowForecast(forecast, scenario.value);
    const resolved = review.resolvedPlayerObservations;
    setOverview(1, 1 - resolved, resolved);
    showLocalHistory(resolved ? (review.scoredObservations ? 'Completed' : 'DNP · Unscored') : 'Pending · ' + review.status);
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
      : resolved ? 'Synthetic review complete. DNP is resolved and unscored.' : review.status + '. Forecast remains pending and unscored.';
  }
  function showBackendReview(review) {
    if (review?.datasetKind !== 'synthetic' || !Array.isArray(review.items) ||
        !['empty', 'waiting', 'ok', 'partial', 'unresolved'].includes(review.status)) throw new Error('Invalid mock review');
    const evaluation = review.evaluation.scheduleOnly;
    showReviewOverview(review);
    summary.textContent = '';
    results.replaceChildren();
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
      const key = 'replay:' + data.forecasts.map(row => row.forecastSha256).join(',');
      setOverview(data.forecasts.length, undefined, undefined, 'Forecasts returned by this replay');
      summary.textContent = '';
      results.replaceChildren();
      if (displayedForecast !== key) {
        forecasts.replaceChildren(...data.forecasts.map(row => card('Retained forecast',
          [formatLisbon(row.startAt), 'Schedule-only · Original probabilities are uncalibrated'],
          row.markets.map(market => market.market + ' · Model projection ' + number(market.projection)), 'Original projections')));
        displayedForecast = key;
      }
      return;
    }
    showReviewOverview(data);
    results.replaceChildren();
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
  function showLocalHistory(state) {
    const row = forecast.rows[0];
    showHistory({ playerLabel: row.playerLabel, status: state,
      details: ['Demonstration executed ' + formatLisbon(forecast.executedAt),
        'Simulated forecast cutoff ' + formatLisbon(row.target.cutoff),
        'Simulated fixture start ' + formatLisbon(row.target.startAt)],
      provenance: 'Synthetic demonstration · Timing unverified · Scenario can be replayed' });
  }
  async function run(view) {
    if (busy) return;
    busy = true;
    for (const button of actionButtons) button.disabled = true;
    scenario.disabled = true;
    root.setAttribute('aria-busy', 'true');
    status.removeAttribute('data-error');
    status.textContent = genuineReplay || readSnapshot ? 'Checking retained genuine evidence…' : view === 'analysis' ? (analyzeMock ? 'Waiting for the local mock backend…' : 'Calculating synthetic projections…')
      : 'Reviewing synthetic results…';
    await new Promise(resolve => setTimeout(resolve, 0));
    try {
      if (readSnapshot) {
        showSnapshot(validateRetainedSnapshot(await readSnapshot()), view);
        return;
      }
      if (genuineReplay) {
        showGenuine(await (view === 'analysis' ? analyzeMock() : reviewMock()), view);
        return;
      }
      if (view === 'analysis') {
        if (analyzeMock) {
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
          setOverview(1, undefined, undefined, 'Forecast returned by this mock analysis');
        } else if (!forecast) {
          forecast = createWorkflowForecast();
          setOverview(1, 1, 0);
          showLocalHistory('Pending');
        }
        results.replaceChildren();
        showForecast();
        status.textContent = analyzeMock ? 'Mock backend preserved a synthetic forecast in the local emulator. Probabilities are uncalibrated.'
          : 'Synthetic analysis complete. Probabilities are experimental and uncalibrated.';
      } else if (reviewMock) showBackendReview(await reviewMock());
      else {
        results.replaceChildren();
        showReview();
      }
    } catch (error) {
      status.setAttribute('data-error', '');
      const code = error?.code?.replace(/^functions\//, '');
      status.textContent = readSnapshot ? 'Retained forecast could not be loaded or verified.' : genuineReplay ? (code === 'failed-precondition'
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
  if (local && !readSnapshot) scenario.addEventListener('change', () => run('review'));
  else {
    scenario.disabled = true;
    get('scenario-control').hidden = true;
  }
  for (const button of actionButtons) button.disabled = false;
  if (analyzeMock) {
    actionButtons[1].disabled = !reviewMock;
    status.textContent = genuineReplay ? 'Retained genuine evidence preview · Live acquisition disabled.' : 'Local mock backend preview.';
  } else if (readSnapshot) void run('analysis');
  else {
    if (dashboard) mountResearchHistory(dashboard);
    setOverview(0, 0, 0);
    status.textContent = 'Run a synthetic analysis to begin.';
  }
}
