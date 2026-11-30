import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSyntheticResearchDemo } from '../research-center-demo.mjs';
import {
  MAX_REPORT_BYTES, MAX_OBSERVATIONS, MARKETS, readResearchReport, validateResearchReport, filterResearchGroups, formatLisbon
} from '../research-center-report.mjs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const demo = createSyntheticResearchDemo;
const all = report => report.groups.flatMap(group => group.observations);
const file = source => ({ size: Buffer.byteLength(source), text: async () => source });

test('same app shell retains Scanner default, five linked sections, viewport preferences and unique IDs', () => {
  const html = read('index.html');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  for (const tab of ['scanner', 'games', 'analyzer', 'checklist', 'research']) {
    assert.match(html, new RegExp('id="tab-' + tab + '" role="tab" data-tab="' + tab +
      '" aria-controls="' + tab + 'Tab" aria-selected="' + (tab === 'scanner') + '"'));
    assert.match(html, new RegExp('id="' + tab + 'Tab"[^>]*role="tabpanel" aria-labelledby="tab-' + tab + '"'));
  }
  assert.match(html, /id="researchTab"[^>]* hidden>/);
  assert.match(html, /No report loaded/);
  assert.match(html, /type="module" src="\.\/research-center\.mjs"/);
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
  assert.match(worker, /relativePath === 'manifest.webmanifest'.*RESEARCH_ASSETS\.includes/);
});
