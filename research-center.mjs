import {
  MARKETS, CLASSIFICATIONS, MODES, LINE_KINDS, MODELS, OUTCOMES, readResearchReport, validateResearchReport,
  filterResearchGroups, formatLisbon
} from './research-center-report.mjs';

const MODE_NOTES = {
  strict_point_in_time: 'Strict admission uses pre-cutoff evidence. Source authenticity remains caller-attested.',
  retrospective_chronological: 'Historical revisions may have unknown availability. These are retrospective estimates.',
  unspecified: 'This group has no supported evidence mode.'
};
const pretty = value => value ? value.replace(/_/g, ' ') : 'Unavailable';
const number = value => Number.isFinite(value) ? new Intl.NumberFormat('en', { maximumFractionDigits: 2 }).format(value) : 'Unavailable';
const percent = value => Number.isFinite(value) ? new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 }).format(value) : 'Unavailable';

export function mountResearchCenter(root) {
  const document = root.ownerDocument;
  const control = key => root.querySelector('[data-rc="' + key + '"]');
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  const terms = (pairs, className) => {
    const list = element('dl', undefined, className);
    for (const [label, value] of pairs) {
      const term = element('div');
      term.append(element('dt', label), element('dd', value));
      list.append(term);
    }
    return list;
  };
  const bullets = (heading, values) => {
    const wrapper = element('div');
    wrapper.append(element('h5', heading));
    if (!values.length) {
      wrapper.append(element('p', 'Unavailable', 'muted'));
      return wrapper;
    }
    const list = element('ul');
    for (const value of values) list.append(element('li', value));
    wrapper.append(list);
    return wrapper;
  };
  const detail = row => {
    const wrapper = element('div');
    const models = element('div', undefined, 'rc-model-grid');
    for (const [id, title] of Object.entries(MODELS)) {
      const model = row.probabilities?.[id];
      const card = element('div', undefined, 'rc-model');
      card.append(element('h5', title), terms(OUTCOMES.map(key => [
        key[0].toUpperCase() + key.slice(1), percent(model?.probabilities?.[key])
      ]), 'rc-model-terms'));
      if (model?.reasons.length) card.append(element('p', model.reasons.map(pretty).join(' · ')));
      models.append(card);
    }
    const archive = row.archiveCoverage;
    const evidence = row.evidence;
    const diagnostics = row.training?.chronologyExclusions;
    const quality = row.training?.adapterQuality;
    const archiveLabel = { complete_verified: 'Complete per supplied attestation',
      known_incomplete: 'Known incomplete', unknown: 'Unknown' };
    wrapper.append(models, terms([
      ['Historical sample SD', number(row.history?.sampleStandardDeviation)],
      ['Model disagreement', OUTCOMES.map(key => key + ' ' + percent(row.disagreement?.[key])).join(' · ')],
      ['Archive completeness', archiveLabel[archive.status]],
      ['Prediction cutoff', formatLisbon(row.target?.cutoff)],
      ['Target linkage', pretty(evidence.targetLinkage)],
      ['Caller source reference', evidence.targetSourceRef ?? 'Unavailable'],
      ['Line provenance', pretty(evidence.lineProvenance)],
      ['Observed at', formatLisbon(row.line?.observedAt)],
      ['Line source', row.line?.sourceId ?? 'Unavailable'],
      ['Availability reference', row.line?.availabilityRef ?? 'Unavailable']
    ], 'rc-detail-terms'));
    const conflicts = [
      ...(diagnostics?.declaredPhaseConflictEventIds ?? []).map(id => 'Competition phase conflict · ' + id),
      ...(diagnostics?.declaredAthleteTeamConflictEventIds ?? []).map(id => 'Athlete-team conflict · ' + id),
      ...(quality?.strictConflictingEventIds ?? []).map(id => 'Strict history conflict · ' + id),
      ...(quality?.retrospectiveConflictingEventIds ?? []).map(id => 'Retrospective history conflict · ' + id)
    ];
    wrapper.append(
      bullets('Training event IDs', row.training?.admittedEventIds ?? []),
      bullets('Archive gaps', [...(archive.missingEventIds ?? []).map(id => 'Missing · ' + id),
        ...(archive.unexpectedEventIds ?? []).map(id => 'Unexpected · ' + id)]),
      bullets('Historical identity conflicts', conflicts),
      bullets('Point projection abstentions', (row.pointProjection?.reasons ?? []).map(pretty)),
      bullets('Research explanations', row.explanations.map(item => item.message))
    );
    return wrapper;
  };
  const card = (row, group) => {
    const node = element('article', undefined, 'rc-card');
    const header = element('div', undefined, 'rc-card-header');
    const identity = element('div');
    const target = row.target;
    identity.append(element('h4', row.playerLabel ?? target?.athleteId ?? 'Unavailable athlete'));
    const fields = [target?.eventId, target?.teamId, target?.opponentId ? 'vs ' + target.opponentId : null].filter(Boolean);
    identity.append(element('p', fields.join(' · ') || 'Event or team unavailable', 'muted'));
    identity.append(element('p', formatLisbon(target?.startAt), 'muted'));
    header.append(identity, element('span', CLASSIFICATIONS[row.classification], 'rc-classification'));
    const lineLabel = row.line ? number(row.line.value) : group.lineKind === 'invalid_line' ||
      row.lineStatus === 'invalid_market_line' ? 'Malformed' : 'Unavailable';
    const eligible = Object.keys(MODELS).filter(id => row.probabilities?.[id]?.eligible).length;
    const details = element('details', undefined, 'rc-detail');
    details.append(element('summary', 'Models and evidence'));
    details.addEventListener('toggle', () => {
      if (details.open && details.children.length === 1) details.append(detail(row));
    });
    node.append(header, terms([
      ['Market · line', (row.market ?? 'Unavailable') + ' · ' + lineLabel],
      ['Expected production', number(row.pointProjection?.projection)],
      ['Valid sample', row.history ? row.history.validSampleSize + ' / ' + row.history.appearanceCount : 'Unavailable'],
      ['Market coverage', percent(row.history?.coverage)],
      ['Eligible probability models', eligible + ' / 3']
    ], 'rc-card-metrics'), details);
    return node;
  };

  let report = null;
  let operation = 0;
  let busy = false;
  const showStatus = (message, error = false) => {
    control('status').textContent = message;
    control('status').toggleAttribute('data-error', error);
  };
  const updateClear = () => { control('clear').disabled = report === null && !busy; };
  const options = (key, first, choices) => {
    for (const [value, label] of [['', first], ...choices]) {
      const option = element('option', label);
      option.value = value;
      control(key).append(option);
    }
    control(key).addEventListener('change', renderGroups);
  };
  function renderGroups() {
    if (!report) return;
    const filters = Object.fromEntries(['market', 'classification', 'mode'].map(key => [key, control(key).value]));
    const groups = filterResearchGroups(report.groups, filters);
    const count = groups.reduce((sum, group) => sum + group.observations.length, 0);
    control('matches').textContent = count ? count + (count === 1 ? ' matching observation' : ' matching observations')
      : report.groups.some(group => group.observations.length) ? 'No observations match the selected filters.'
        : 'This report contains no research observations.';
    const content = document.createDocumentFragment();
    for (const group of groups) {
      const section = element('section', undefined, 'rc-group');
      section.append(element('h3', MODES[group.evidenceMode] + ' · ' + LINE_KINDS[group.lineKind]),
        element('p', MODE_NOTES[group.evidenceMode], 'muted'));
      if (group.lineKind === 'observed_bookmaker') section.append(
        element('p', 'An observed line is historical metadata. Current offer availability is unknown.', 'muted'));
      for (const row of group.observations) section.append(card(row, group));
      content.append(section);
    }
    control('results').replaceChildren(content);
  }
  function display(next, demo) {
    report = next;
    control('source').textContent = demo ? 'Synthetic demonstration'
      : next.datasetKind === 'synthetic' ? 'Imported synthetic research' : 'Imported historical research';
    control('cutoff').textContent = 'Report cutoff · ' + formatLisbon(next.reportCutoff);
    const rows = next.groups.flatMap(group => group.observations);
    const ready = rows.filter(row => row.classification === 'research_ready').length;
    const partial = rows.filter(row => row.classification === 'partial_research').length;
    const eligible = rows.reduce((sum, row) => sum + row.eligibleModelOutputCount, 0);
    control('summary').replaceChildren(...terms([
      ['Total observations', rows.length], ['Research ready', ready], ['Partial research', partial],
      ['Abstained or invalid', rows.length - ready - partial], ['Eligible forecasts', eligible]
    ], 'rc-stat-grid').children);
    for (const key of ['market', 'classification', 'mode']) control(key).value = '';
    control('report').hidden = false;
    renderGroups();
    showStatus(demo ? 'Synthetic data generated locally.' : 'Local report loaded. Source authenticity is caller-supplied.');
  }
  async function load(read, demo) {
    const ticket = ++operation;
    busy = true;
    updateClear();
    showStatus(demo ? 'Generating synthetic demonstration…' : 'Reading local report…');
    try {
      const next = await read();
      if (ticket === operation) display(next, demo);
    } catch (error) {
      if (ticket === operation) showStatus(demo ? 'The synthetic demonstration could not be loaded.' : error.message, true);
    } finally {
      if (ticket === operation) {
        busy = false;
        updateClear();
      }
    }
  }

  options('market', 'All markets', MARKETS.map(market => [market, market]));
  options('classification', 'All classifications', Object.entries(CLASSIFICATIONS));
  options('mode', 'All evidence modes', Object.entries(MODES));
  control('import').addEventListener('click', () => control('file').click());
  control('file').addEventListener('change', event => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) void load(() => readResearchReport(file), false);
  });
  control('demo').addEventListener('click', () => {
    void load(async () => {
      const { createSyntheticResearchDemo } = await import('./research-center-demo.mjs');
      return validateResearchReport(createSyntheticResearchDemo());
    }, true);
  });
  control('clear').addEventListener('click', () => {
    operation++;
    busy = false;
    report = null;
    control('report').hidden = true;
    control('results').replaceChildren();
    control('summary').replaceChildren();
    control('source').textContent = '';
    control('cutoff').textContent = '';
    control('matches').textContent = '';
    updateClear();
    showStatus('No report loaded. Import a local JSON report or load the synthetic demonstration.');
  });
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('researchTab');
  if (root) mountResearchCenter(root);
}
