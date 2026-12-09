import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createSyntheticResearchDemo } from '../research-center-demo.mjs';
import { rankResearchCandidates } from '../research-candidate-ranking.mjs';
import {
  MAX_REPORT_BYTES, MAX_OBSERVATIONS, MARKETS, readResearchReport, validateResearchReport, filterResearchGroups, formatLisbon
} from '../research-center-report.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const demo = createSyntheticResearchDemo;
const all = report => report.groups.flatMap(group => group.observations);
const file = source => ({ size: Buffer.byteLength(source), text: async () => source });

test('same app shell opens on the Board, six linked sections, viewport preferences and unique IDs', () => {
  const html = read('index.html');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const tab of ['board', 'scanner', 'games', 'analyzer', 'checklist', 'research']) {
    assert.match(html, new RegExp('id="tab-' + tab + '" role="tab" data-tab="' + tab +
      '" aria-controls="' + tab + 'Tab" aria-selected="' + (tab === 'board') + '"'));
    assert.match(html, new RegExp('id="' + tab + 'Tab"[^>]*role="tabpanel" aria-labelledby="tab-' + tab + '"'));
  }
  assert.match(html, /id="researchTab"[^>]* hidden>/);
  // Only the selected tab shows at start.
  assert.match(html, /id="scannerTab"[^>]* hidden>/);
  assert.match(html, /id="checklistTab"[^>]* hidden>/);
  assert.match(html, /No report loaded/);
  assert.match(html, /Loading Research Center/);
  assert.match(html, /data-rc="import" disabled/);
  assert.match(html, /data-rc="demo" disabled/);
  assert.match(html, /import\('\.\/research-center\.mjs'\)/);
  assert.match(html, /Research Center could not load completely/);
  assert.match(html, /localStorage\.getItem\("nba-layout-mode"\)/);
  assert.match(html, /width=device-width,initial-scale=1,user-scalable=yes/);
  assert.match(html, /minimum-scale=0.25,maximum-scale=5,user-scalable=yes/);
});

test('ranking-engine synthetic demo is valid, reproducible and includes every requested state', () => {
  const report = validateResearchReport(demo());
  assert.deepEqual(report, demo());
  assert.equal(report.datasetKind, 'synthetic');
  const rows = all(report);
  const classifications = new Set(rows.map(row => row.classification));
  for (const name of ['research_ready', 'partial_research', 'missing_line', 'insufficient_evidence']) {
    assert.ok(classifications.has(name), name);
  }
  const whole = rows.find(row => row.market === 'PTS');
  assert.ok(whole.probabilities.P0.probabilities.push > 0);
  assert.equal(rows.find(row => row.market === 'PRA').probabilities.P1.probabilities.push, 0);
  assert.equal(whole.archiveCoverage.status, 'unknown');
  assert.ok(rows.some(row => row.evidence.mode === 'retrospective_chronological'));
  assert.ok(rows.every(row => row.playerLabel.includes('synthetic')));
});

test('local report import validates JSON and schema and reads no oversized payload', async () => {
  const report = demo();
  assert.deepEqual(await readResearchReport(file(JSON.stringify(report))), report);
  await assert.rejects(() => readResearchReport(file('{')), /valid JSON/);
  await assert.rejects(() => readResearchReport(file(JSON.stringify({ ...report, schemaVersion: 2 }))), /Unsupported/);
  await assert.rejects(() => readResearchReport({ size: MAX_REPORT_BYTES + 1, text() {
    assert.fail('Unexpected read');
  } }), /2 MiB/);
  const oversized = { ...report, groups: [{ ...report.groups[0], observations: Array(MAX_OBSERVATIONS + 1).fill({}) }] };
  assert.throws(() => validateResearchReport(oversized), /300 observations/);
});

test('rejects duplicate IDs, contradictory groups, probabilities, forecasts and declarations', () => {
  const report = demo();
  const group = report.groups.find(group => group.observations.some(row => row.market === 'PTS'));
  const ready = group.observations.find(row => row.market === 'PTS');
  const clone = (row, change) => ({ ...report, groups: [{ ...group, observations: [row, change] }] });
  assert.throws(() => validateResearchReport(clone(ready, ready)), /duplicate/);
  const badTeam = { ...ready, observationId: 'different', target: { ...ready.target, teamId: 'another-team' } };
  assert.throws(() => validateResearchReport(clone(ready, badTeam)), /Contradictory/);
  assert.throws(() => validateResearchReport(clone(ready, { ...ready, observationId: 'different-id' })), /Duplicate market-line/);
  const targetInHistory = { ...ready, training: { ...ready.training, admittedEventIds: [ready.target.eventId] } };
  assert.throws(() => validateResearchReport({ ...report, groups: [{ ...group, observations: [targetInHistory] }] }), /training/);
  const badCount = { ...ready, observationId: 'counts', eligibleModelOutputCount: 0 };
  assert.throws(() => validateResearchReport(clone(ready, badCount)), /contradicts/);
  const badMode = { ...ready, observationId: 'mode', evidence: { ...ready.evidence, mode: 'retrospective_chronological' } };
  assert.throws(() => validateResearchReport(clone(ready, badMode)), /Invalid/);
  const badProbability = { ...ready, observationId: 'probabilities', probabilities: {
    ...ready.probabilities, P0: { ...ready.probabilities.P0, probabilities: { over: 1, under: 1, push: 0 } }
  } };
  assert.throws(() => validateResearchReport(clone(ready, badProbability)), /probabilities/);
});

test('rejects all four independently reproduced ready-row contradictions', () => {
  const cases = [
    [row => { row.history.validSampleSize = 0; row.history.coverage = 0; }, /historical sample/],
    [row => { row.evidence.targetSourceRef = null; }, /Target linkage/],
    [row => { row.training = null; }, /training evidence/],
    [row => { row.disagreement = { over: 1, under: 1, push: 1 }; }, /Model disagreement/]
  ];
  for (const [mutate, error] of cases) {
    const report = demo();
    const ready = all(report).find(row => row.classification === 'research_ready');
    mutate(ready);
    assert.throws(() => validateResearchReport(report), error);
  }
});

test('accepts original ranking contract states and rejects incompatible windows, provenance and model support', () => {
  const report = demo();
  for (const row of all(report)) delete row.playerLabel;
  assert.equal(validateResearchReport(report), report);
  const sparse = all(report).find(row => row.classification === 'partial_research');
  assert.equal(sparse.evidence.mode, 'retrospective_chronological');
  assert.deepEqual(sparse.disagreement, { over: null, under: null, push: null });
  sparse.disagreement = null;
  assert.equal(validateResearchReport(report), report);
  const cases = [
    [row => { row.training.recentEventIds.reverse(); }, /training/],
    [row => { row.training.precedingEventIds.pop(); }, /training/],
    [row => { row.training.provenance.shift(); }, /training/],
    [row => { row.training.provenance[0].observedAt = row.target.cutoff; }, /training/],
    [row => { row.pointProjection.recentProductionPerMinute.sampleSize = 2; }, /rate windows/],
    [row => { row.probabilities.P1.effectiveSigma += 1; }, /dispersion/],
    [row => { row.probabilities.P2.rate += 1; }, /rate/],
    [row => { row.history.counts.over = 0; }, /P0 eligibility/],
    [row => { row.disagreement = null; }, /Model disagreement/]
  ];
  for (const [mutate, error] of cases) {
    const changed = demo();
    mutate(all(changed).find(row => row.classification === 'research_ready'));
    assert.throws(() => validateResearchReport(changed), error);
  }
  const { target } = all(demo()).find(row => row.classification === 'research_ready');
  const quarantine = rankResearchCandidates({
    schemaVersion: 1, reportCutoff: target.cutoff, datasetKind: 'synthetic',
    candidates: [
      { observationId: 'original', target, targetEvidence: { ...target, sourceRef: 'source' },
        evidenceMode: 'strict_point_in_time', market: 'PTS', line: null },
      { observationId: 'contradictory', target: { ...target, teamId: target.opponentId, opponentId: target.teamId },
        evidenceMode: 'strict_point_in_time', market: 'PTS', line: null }
    ]
  });
  assert.ok(all(quarantine).every(row => row.classification === 'invalid_or_conflicting_input'));
  assert.equal(validateResearchReport(quarantine), quarantine);
  const altered = demo();
  all(altered).find(row => row.classification === 'partial_research').training.provenance[0].finalAt =
    altered.reportCutoff;
  assert.throws(() => validateResearchReport(altered), /training/);
  const rounded = demo();
  all(rounded).find(row => row.classification === 'research_ready').disagreement.over += 5e-13;
  assert.equal(validateResearchReport(rounded), rounded);
});

test('strict observed-line eligibility requires internally consistent pre-cutoff evidence', () => {
  function observedReport() {
    const report = demo();
    const ready = all(report).find(row => row.classification === 'research_ready');
    ready.line = { ...ready.line, kind: 'observed_bookmaker', sourceId: 'caller-book', availabilityRef: 'source-receipt',
      observedAt: ready.target.cutoff - 1, originalLine: String(ready.line.value), sourceEventId: ready.target.eventId };
    ready.evidence.lineProvenance = 'caller_attested_observation';
    report.groups = [{ evidenceMode: ready.evidence.mode, lineKind: ready.line.kind, observations: [ready] }];
    return report;
  }
  assert.equal(validateResearchReport(observedReport()).groups[0].lineKind, 'observed_bookmaker');
  for (const mutate of [
    row => { row.line.sourceId = null; }, row => { row.line.availabilityRef = null; },
    row => { row.line.observedAt = null; }, row => { row.line.observedAt = row.target.cutoff; },
    row => { row.line.sourceEventId = 'wrong-event'; }, row => { row.line.originalLine = '999'; },
    row => { row.evidence.lineProvenance = 'missing_or_unverified'; },
    row => { row.line.derivedFromEventIds = [row.target.eventId]; }
  ]) {
    const report = observedReport();
    mutate(all(report)[0]);
    assert.throws(() => validateResearchReport(report), /line contradicts/);
  }
});

test('market, classification and evidence filters preserve the report order and handle empty results', () => {
  const report = demo();
  const ready = all(report).find(row => row.classification === 'research_ready');
  const group = { evidenceMode: ready.evidence.mode, observations: MARKETS.map(market => ({ ...ready, market })).reverse() };
  for (const market of MARKETS) {
    assert.equal(filterResearchGroups([group], { market })[0].observations[0].market, market);
  }
  for (const mode of ['retrospective_chronological', 'strict_point_in_time']) {
    const filtered = filterResearchGroups(report.groups, { mode, classification: 'research_ready' });
    assert.deepEqual(filtered.flatMap(group => group.observations), all(report)
      .filter(row => row.classification === 'research_ready' && row.evidence.mode === mode));
  }
  assert.deepEqual(filterResearchGroups(report.groups, { market: 'PA', classification: 'missing_line' }), []);
});

test('Europe/Lisbon shows summer offset, midnight and 24-hour times', () => {
  assert.match(formatLisbon(Date.UTC(2026, 6, 4, 22, 7)), /23:07 Lisbon$/);
  assert.match(formatLisbon(Date.UTC(2026, 0, 4, 0, 4)), /00:04 Lisbon$/);
  assert.equal(formatLisbon(null), 'Unavailable');
});

test('renderer uses text nodes, fixed zero recommendations and no provider, Firebase or persistence API', () => {
  const source = read('research-center.mjs');
  assert.match(source, /node\.textContent = text/);
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|localStorage|indexedDB|fetch\(|firebase/i);
  assert.match(source, /createElement\(tag\)/);
  assert.match(read('index.html'), /No qualifying betting picks\. Validated betting recommendations: <strong>0<\/strong>/);
});

test('service worker allowlist covers every same-origin static or lazy Research Center dependency', () => {
  const worker = read('sw.js');
  const visited = new Set();
  const walk = path => {
    if (visited.has(path)) return;
    visited.add(path);
    assert.ok(worker.includes("'" + path + "'"), path);
    const imports = [...read(path).matchAll(/(?:from\s+|import\()['"]\.\/([^'"]+\.mjs)['"]/g)];
    for (const match of imports) walk(match[1]);
  };
  walk('research-center.mjs');
  assert.match(worker, /url\.origin !== APP_SCOPE\.origin/);
  const manifest = Object.fromEntries([...worker.matchAll(/'([^']+)': '([a-f0-9]{64})'/g)]
    .map(([, path, digest]) => [path, digest]));
  assert.deepEqual(Object.keys(manifest).sort(), ['index.html', 'manifest.webmanifest', 'icon.svg', ...visited].sort());
  for (const [path, digest] of Object.entries(manifest)) {
    assert.equal(createHash('sha256').update(read(path).replace(/\r\n/g, '\n')).digest('hex'), digest, path);
  }
  assert.match(worker, /Object\.hasOwn\(SHELL_ASSETS, path\)/);
});
