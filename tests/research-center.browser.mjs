// Optional real-browser smoke test. Uses installed Chromium and Node built-ins only.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSyntheticResearchDemo } from '../research-center-demo.mjs';
import mockAnalysis from '../functions/mock-research-analysis.js';
import staging from '../functions/stage-research-models.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(process.argv[2] ?? join(tmpdir(), 'nba-research-center-screenshots'));
const chromeBin = process.env.CHROME_BIN || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const scratch = await mkdtemp(join(tmpdir(), 'nba-research-center-browser-'));
await mkdir(output, { recursive: true });
const prefix = '/preview/nba-betting-tracker/';
let blockWorkflow = false;
let backendMode = 'disabled';
let backendCalls = 0;
let retainedCalls = 0;
let reviewCalls = 0;
let reviewMode = 'empty';
const mockReview = (status, items = []) => ({ datasetKind: 'synthetic', status, items,
  newlyReconciled: status === 'partial' ? 1 : 0, alreadyReviewed: status === 'ok' ? 1 : 0,
  unresolved: status === 'partial' ? 1 : 0,
  pending: { dueRemaining: status === 'partial', waiting: status === 'partial', discoveryPending: false },
  evaluation: { scheduleOnly: { distinctGames: items.length ? 1 : 0, distinctPlayers: items.length ? 1 : 0,
    eligibleMarkets: items.length ? 1 : 0, markets: {} }, timingQualified: { forecasts: 0 } }
});
const models = join(scratch, 'research-models');
staging.stageResearchModels(models);
class CallableError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
let mockTime = Date.parse('2026-12-01T22:00:00Z');
const mockOptions = {
  HttpsError: CallableError, ownerUid: 'synthetic-browser-user', enabled: () => backendMode !== 'disabled',
  now: () => mockTime++,
  loadRanker: async () => (await import(pathToFileURL(join(models, 'research-candidate-ranking.mjs')))).rankResearchCandidates
};
const forecasts = new Map();
const analyze = mockAnalysis.createMockResearchAnalysis({
  ...mockOptions, store: {
    get: key => forecasts.get(key),
    run: (_key, operation) => operation(),
    acquire: (_key, _fresh, load) => load(),
    create: (key, record) => { forecasts.set(key, record); return true; }
  }
});
const empty = mockAnalysis.createMockResearchAnalysis({
  ...mockOptions, provider: { fixtures: () => [] },
  store: { get: () => undefined, run: (_key, operation) => operation(), acquire: (_key, _fresh, load) => load() }
});
const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname;
  if (path === prefix + 'retained-test' && req.method === 'POST') {
    retainedCalls++;
    const data = { status: 'ok', mode: 'retained-replay', datasetKind: 'genuine', newlyReconciled: 0,
      alreadyReviewed: 1, outcomeFingerprints: ['a'.repeat(64)], forecasts: [{ forecastSha256: 'b'.repeat(64), startAt: Date.parse('2026-12-01T22:00:00Z'), markets: [] }], evaluation: null };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data }));
    return;
  }
  if (path === prefix + 'mock-review-test' && req.method === 'POST') {
    reviewCalls++;
    const player = { playerLabel: 'Jordan Orbit · synthetic', fixtureId: 'demo-fixture-local', status: 'played',
      persisted: true, markets: [{ market: 'PTS', projection: 18, actual: { value: 19 }, error: -1,
        absoluteError: 1, line: 17.5, scores: {} }] };
    const pending = { forecastId: 'demo-pending', status: 'missing_box', persisted: false, markets: [] };
    const response = reviewMode === 'disabled' ? { code: 'failed-precondition' } :
      { data: mockReview(reviewMode, reviewMode === 'partial' ? [player, pending] : reviewMode === 'ok' ? [player] : []) };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
    return;
  }
  if (path === prefix + 'mock-research-test' && req.method === 'POST') {
    backendCalls++;
    if (backendMode === 'full') { res.writeHead(200).end(JSON.stringify({ code: 'resource-exhausted' })); return; }
    if (backendMode === 'unavailable') { res.writeHead(503).end(); return; }
    let response;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const uid = backendMode === 'denied' ? 'non-owner' : 'synthetic-browser-user';
      const handler = backendMode === 'empty' ? empty : analyze;
      response = { data: await handler({ data, auth: { uid, token: { email_verified: true } } }) };
    } catch (error) { response = { code: error.code ?? 'internal' }; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(response));
    return;
  }
  const name = path.startsWith(prefix) ? path.slice(prefix.length) || 'index.html' : '';
  if (!/^[\w.-]+$/.test(name) || name.startsWith('.')) { res.writeHead(404).end(); return; }
  if (blockWorkflow && name === 'research-workflow.mjs') { res.writeHead(503).end(); return; }
  try {
    const data = (await readFile(join(root, name), 'utf8')).replace(/\r\n/g, '\n');
    const type = name.endsWith('.mjs') || name.endsWith('.js') ? 'text/javascript'
      : name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.svg') ? 'image/svg+xml' : 'application/json';
    res.writeHead(200, { 'Content-Type': type }).end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const origin = 'http://127.0.0.1:' + server.address().port;
const stubs = {
  'firebase-app.js': 'export const initializeApp = () => ({})',
  'firebase-auth.js': 'export class GoogleAuthProvider {}; export const connectAuthEmulator=()=>{};' +
    'export const getAuth=()=>({currentUser:{uid:"synthetic-browser-user"}});' +
    'export const onAuthStateChanged=(a,cb)=>queueMicrotask(()=>cb(a.currentUser));' +
    'export const signInWithPopup=()=>{},signInWithRedirect=()=>{},getRedirectResult=async()=>null,signOut=()=>{};',
  'firebase-firestore.js': 'globalThis.fixtureFirestoreCalls=0; export const connectFirestoreEmulator=()=>{};' +
    'export const getFirestore=()=>({}),doc=()=>({}),collection=()=>({}),query=()=>({}),orderBy=()=>({}),limit=()=>({}),startAfter=()=>({});' +
    'export const onSnapshot=()=>{fixtureFirestoreCalls++;return ()=>{};};' +
    'export const getDocsFromServer=()=>{fixtureFirestoreCalls++;},getDocFromServer=getDocsFromServer,' +
    'runTransaction=getDocsFromServer,serverTimestamp=()=>null;',
  'firebase-functions.js': 'export const getFunctions=()=>({}),connectFunctionsEmulator=()=>{};' +
    'export const httpsCallable=(_,name)=>async data=>{if(!["researchAnalyzeMock","researchReviewMock","researchAnalyzeGenuine","researchReviewGenuine"].includes(name)){fixtureFirestoreCalls++;return;}' +
    'const reply=await fetch(name.endsWith("Genuine")?"./retained-test":name==="researchReviewMock"?"./mock-review-test":"./mock-research-test",{method:"POST",body:JSON.stringify(data)});' +
    'if(!reply.ok)throw Object.assign(new Error(),{code:"functions/unavailable"});' +
    'const result=await reply.json(); if(result.code)throw Object.assign(new Error(),{code:"functions/"+result.code});return result;};'
};
const chrome = spawn(chromeBin, ['--headless=new', '--disable-background-networking', '--no-first-run',
  '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
  '--disable-component-update', '--disable-sync', '--remote-debugging-port=0', '--user-data-dir=' + scratch, 'about:blank'],
{ windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
let webSocket;
const delay = ms => new Promise(resolveDelay => setTimeout(resolveDelay, ms));
try {
  const endpoint = await new Promise((resolveEndpoint, reject) => {
    let output = '';
    const timeout = setTimeout(() => reject(new Error('Chromium debugging endpoint did not start: ' + output)), 15000);
    chrome.on('error', error => { clearTimeout(timeout); reject(error); });
    chrome.stderr.on('data', chunk => {
      output += chunk;
      const match = /DevTools listening on ws:\/\/(127\.0\.0\.1:\d+)/.exec(output);
      if (match) { clearTimeout(timeout); resolveEndpoint('http://' + match[1]); }
    });
  });
  const targets = await (await fetch(endpoint + '/json/list')).json();
  webSocket = new WebSocket(targets.find(row => row.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolveOpen, reject) => {
    webSocket.addEventListener('open', resolveOpen, { once: true });
    webSocket.addEventListener('error', reject, { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const external = [];
  const pageErrors = [];
  const call = (method, params = {}) => new Promise((resolveCall, reject) => {
    const id = ++nextId;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, 10000);
    pending.set(id, { resolveCall, reject, timeout });
    webSocket.send(JSON.stringify({ id, method, params }));
  });
  webSocket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const current = pending.get(message.id);
      if (!current) return;
      clearTimeout(current.timeout);
      pending.delete(message.id);
      if (message.error) current.reject(new Error(message.error.message));
      else current.resolveCall(message.result);
    }
    if (message.method === 'Runtime.exceptionThrown') {
      pageErrors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
    if (message.method !== 'Fetch.requestPaused') return;
    const { request, requestId } = message.params;
    if (request.url.startsWith(origin + '/')) {
      void call('Fetch.continueRequest', { requestId });
      return;
    }
    external.push(request.url);
    const url = new URL(request.url);
    const mock = url.hostname === 'www.gstatic.com' ? stubs[basename(url.pathname)] : null;
    const scoreboards = url.hostname === 'site.api.espn.com';
    const body = mock || (scoreboards ? '{"events":[]}' : '');
    void call('Fetch.fulfillRequest', {
      requestId, responseCode: mock || scoreboards ? 200 : 403,
      responseHeaders: [
        { name: 'Content-Type', value: mock ? 'text/javascript' : 'application/json' },
        { name: 'Access-Control-Allow-Origin', value: '*' }
      ],
      body: Buffer.from(body).toString('base64')
    });
  });
  const js = async expression => {
    const response = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? expression);
    return response.result.value;
  };
  const wait = async expression => {
    for (let i = 0; i < 80; i++) {
      if (await js(expression)) return;
      await delay(50);
    }
    throw new Error('Value did not settle: ' + expression + '\n' + pageErrors.join('\n'));
  };
  const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()');
  const filter = (name, value) => js(`(() => {
    const select=document.querySelector('[data-rc=${name}]');
    select.value=${JSON.stringify(value)};
    select.dispatchEvent(new Event('change'));
  })()`);
  const screenshot = async name => {
    const { data } = await call('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(output, name), Buffer.from(data, 'base64'));
  };
  const dimensions = (width, height, mobile) => call('Emulation.setDeviceMetricsOverride', {
    width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile
  });
  const fit = () => js(`[...document.querySelectorAll('#researchTab, #researchTab .rc-card, #researchTab .rc-detail')]
    .filter(node=>node.getClientRects().length).every(node=>node.scrollWidth<=node.clientWidth+1)`);
  await call('Runtime.enable');
  await call('Page.enable');
  await call('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await dimensions(1080, 1300, false);
  await call('Page.navigate', { url: origin + prefix });
  await wait(`document.readyState === 'complete' && document.querySelectorAll('[data-rc=market] option').length === 9 &&
    getComputedStyle(document.getElementById('app')).display==='block' && document.getElementById('refreshGames').disabled===false &&
    fixtureFirestoreCalls===1`);
  assert.equal(await js(`document.querySelector('[aria-selected=true]').dataset.tab`), 'scanner');
  assert.equal(await js(`document.getElementById('researchTab').hidden`), true);
  assert.equal(await js(`document.getElementById('researchWorkflow').hidden`), true);
  await js("document.getElementById('tab-scanner').focus()");
  await call('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'End', code: 'End', windowsVirtualKeyCode: 35 });
  await wait("document.activeElement.id === 'tab-research'");
  await call('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 });
  await call('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
  await wait("!document.getElementById('researchTab').hidden");
  assert.equal(await js("document.querySelector('[data-rc=report]').hidden"), true);
  assert.match(await js("document.querySelector('[data-rc=status]').textContent"), /No report loaded/);
  const externalBefore = external.length;
  const operationsBefore = await js('fixtureFirestoreCalls');
  await click('[data-rc=demo]');
  await wait("document.querySelector('[data-rc=source]').textContent === 'Synthetic demonstration'");
  await filter('mode', 'strict_point_in_time');
  await filter('market', 'PTS');
  await click('.rc-detail summary');
  await wait("document.querySelector('.rc-detail')?.textContent.includes('Push')");
  assert.ok(await fit());
  await screenshot('research-center-desktop.png');
  await filter('market', 'PA');
  assert.match(await js("document.querySelector('[data-rc=matches]').textContent"), /No observations match/);
  await filter('market', '');
  await filter('classification', 'missing_line');
  assert.equal(await js("document.querySelectorAll('.rc-card').length"), 1);
  assert.match(await js("document.querySelector('.rc-card').textContent"), /Unavailable/);

  await dimensions(390, 1050, true);
  await click('#layoutModeToggle');
  await wait("document.querySelector('meta[name=viewport]').content.includes('width=device-width')");
  assert.equal(await js("localStorage.getItem('nba-layout-mode')"), 'mobile');
  for (const width of [320, 390]) {
    await dimensions(width, 1050, true);
    await wait('innerWidth === ' + width);
    assert.ok(await fit());
  }
  await call('Emulation.setPageScaleFactor', { pageScaleFactor: 1.6 });
  await wait('visualViewport.scale > 1');
  await call('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
  await wait('visualViewport.scale <= 1.01');
  await filter('classification', '');
  await filter('market', 'PTS');
  await click('.rc-detail summary');
  await wait("document.querySelector('.rc-detail')?.textContent.includes('Push')");
  await screenshot('research-center-mobile.png');
  await js("document.querySelector('.rc-card').scrollIntoView()");
  await screenshot('research-center-mobile-details.png');
  await click('#layoutModeToggle');
  await wait("document.querySelector('meta[name=viewport]').content.includes('width=800')");
  assert.equal(await js("localStorage.getItem('nba-layout-mode')"), 'wide');
  assert.ok(await fit());
  await click('#layoutModeToggle');
  await wait('innerWidth === 390');

  await call('DOM.enable');
  const setFile = async (name, content) => {
    const path = join(scratch, name);
    await writeFile(path, content);
    const { root } = await call('DOM.getDocument');
    const { nodeId } = await call('DOM.querySelector', { nodeId: root.nodeId, selector: '[data-rc=file]' });
    await call('DOM.setFileInputFiles', { nodeId, files: [path] });
  };
  await dimensions(1080, 1300, false);
  await setFile('desktop-import.json', JSON.stringify(createSyntheticResearchDemo()));
  await wait("document.querySelector('[data-rc=source]').textContent === 'Imported synthetic research'");
  await dimensions(390, 1050, true);
  await wait('innerWidth === 390');
  await setFile('bad.json', '{');
  await wait("document.querySelector('[data-rc=status]').textContent.includes('not valid JSON')");
  const report = createSyntheticResearchDemo();
  const sampleGroup = report.groups.find(group => group.observations.some(row => row.market === 'PTS'));
  const sample = sampleGroup.observations.find(row => row.market === 'PTS');
  const untrusted = '<img src=x onerror=alert(1)> ' + 'long-'.repeat(65);
  report.groups = [{ ...sampleGroup, observations: Array.from({ length: 120 }, (_, i) => ({
    ...sample, observationId: 'observation-' + i, target: { ...sample.target, eventId: 'test-event-' + i },
    playerLabel: i ? 'Synthetic ' + i : untrusted,
    explanations: [{ code: 'example', message: untrusted }]
  })) }];
  report.summary.validatedBettingRecommendations = 120;
  report.bettingRecommendations.count = 120;
  await setFile('report.json', JSON.stringify(report));
  await wait("document.querySelectorAll('.rc-card').length === 120");
  assert.equal(await js("document.querySelector('.rc-card h4').textContent"), untrusted);
  assert.equal(await js("document.querySelector('#researchTab img')"), null);
  assert.match(await js("document.querySelector('.rc-no-picks').textContent"), /recommendations: 0/);
  await click('.rc-detail summary');
  await wait("document.querySelector('.rc-detail')?.textContent.includes('onerror')");
  assert.ok(await fit());
  const invalid = structuredClone(report);
  invalid.groups[0].observations[0].training = null;
  await setFile('contradictory.json', JSON.stringify(invalid));
  await wait("document.querySelector('[data-rc=status]').textContent.includes('require historical sample and training evidence')");
  assert.equal(await js("document.querySelector('[data-rc=source]').textContent"), 'Imported synthetic research');
  assert.equal(await js("document.querySelectorAll('.rc-card').length"), 120);
  assert.equal(await js("document.querySelector('.rc-card h4').textContent"), untrusted);
  assert.match(await js("document.querySelector('.rc-no-picks').textContent"), /recommendations: 0/);
  await click('[data-rc=clear]');
  assert.equal(await js("document.querySelector('[data-rc=report]').hidden"), true);
  assert.equal(await js("document.querySelectorAll('.rc-card').length"), 0);
  for (const tab of ['scanner', 'games', 'analyzer', 'checklist']) {
    await click('[data-tab=' + tab + ']');
    assert.equal(await js(`document.getElementById('${tab}Tab').hidden`), false);
    assert.equal(await js("document.getElementById('researchTab').hidden"), true);
  }
  assert.equal(external.length, externalBefore);
  assert.equal(await js('fixtureFirestoreCalls'), operationsBefore);
  assert.deepEqual(pageErrors, []);

  await dimensions(1080, 1300, false);
  await call('Page.navigate', { url: origin + prefix + '?researchPrototype=1' });
  await wait(`document.readyState === 'complete' && document.getElementById('refreshGames').disabled === false &&
    document.querySelector('[data-rw=analyze]').disabled === false && fixtureFirestoreCalls === 1`);
  // The app registers only on HTTPS. Loopback is secure for workers in this test.
  await js("navigator.serviceWorker.register('./sw.js').then(() => true)");
  await wait('Boolean(navigator.serviceWorker.controller)');
  await click('[data-tab=research]');
  const workflowExternal = external.length;
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('No completed observations')");
  await call('Network.enable');
  await call('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  assert.equal(await js(`(() => {
    document.querySelector('[data-rw=analyze]').click();
    return document.getElementById('researchWorkflow').getAttribute('aria-busy');
  })()`), 'true');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Synthetic analysis complete')");
  assert.equal(await js("document.querySelectorAll('[data-rw=forecasts] .rc-card').length"), 8);
  await click('#researchWorkflow details summary');
  assert.ok(await fit());
  assert.match(await js("document.querySelector('[data-rw=forecasts] .rc-card').textContent"), /Over model disagreement \d+\.\d pp/);
  await screenshot('research-workflow-desktop.png');
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Errors are descriptive')");
  const workflowSummary = () => js("document.querySelector('[data-rw=summary]').textContent");
  assert.match(await workflowSummary(), /Completed fixtures: 1 · Resolved player observations: 1 · Unresolved participation: 0 · Scored observations: 1 · Timing-qualified: 0/);
  await dimensions(390, 1050, true);
  await wait('innerWidth === 390');
  await click('[data-rw=analyze]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Synthetic analysis complete')");
  assert.equal(await js("document.querySelectorAll('[data-rw=forecasts] .rc-card').length"), 8);
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Errors are descriptive')");
  await click('#researchWorkflow details summary');
  await js("document.getElementById('researchWorkflow').scrollIntoView()");
  await screenshot('research-workflow-android-390.png');
  await dimensions(320, 1050, true);
  await wait('innerWidth === 320');
  assert.ok(await fit());
  for (const scenario of ['dnp', 'unresolved']) {
    await js(`(() => {
      const field = document.querySelector('[data-rw=scenario]');
      field.value = ${JSON.stringify(scenario)};
      field.dispatchEvent(new Event('change'));
    })()`);
    await wait("document.querySelector('[data-rw=status]').textContent.includes('unscored')");
    const summary = await workflowSummary();
    assert.ok(summary.includes('Completed fixtures: 1'));
    assert.ok(summary.includes('Resolved player observations: ' + Number(scenario === 'dnp')));
    assert.ok(summary.includes('Unresolved participation: ' + Number(scenario === 'unresolved')));
    assert.ok(summary.includes('Scored observations: 0'));
    assert.equal(await js("document.querySelectorAll('[data-rw=results] .rc-card').length"), 0);
  }
  assert.equal(external.length, workflowExternal);
  assert.equal(await js('fixtureFirestoreCalls'), 1);
  await call('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await call('Network.setBypassServiceWorker', { bypass: true });
  blockWorkflow = true;
  await call('Page.navigate', { url: origin + prefix + '?researchPrototype=1&moduleFailure=1' });
  await wait("document.querySelector('[data-rw=status]').hasAttribute('data-error')");
  assert.equal(await js("document.querySelector('[data-rw=analyze]').disabled"), true);
  assert.equal(await js("document.getElementById('researchTab').dataset.researchState"), 'ready');
  assert.equal(backendCalls, 0);

  blockWorkflow = false;
  await dimensions(1080, 1300, false);
  await call('Page.navigate', { url: origin + prefix + '?researchPrototype=1&researchBackend=mock' });
  await wait(`document.readyState === 'complete' && document.querySelector('[data-rw=analyze]').disabled === false &&
    fixtureFirestoreCalls === 1`);
  await click('[data-tab=research]');
  assert.equal(await js("document.querySelector('[data-rw=review]').disabled"), false);
  const changeBackendScenario = () => js(`(() => {
    const field = document.querySelector('[data-rw=scenario]');
    const state = [field.disabled, document.querySelector('[data-rw=scenario-control]').hidden];
    field.value = 'dnp';
    field.dispatchEvent(new Event('change'));
    return state;
  })()`);
  assert.deepEqual(await changeBackendScenario(), [true, true]);
  assert.equal(await js("document.querySelector('[data-rw=review]').disabled"), false);
  assert.equal(reviewCalls, 0);
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('No completed games to review')");
  assert.equal(reviewCalls, 1);
  const mockExternal = external.length;
  for (const [mode, message] of [
    ['disabled', 'mock backend is disabled'], ['denied', 'verified demo owner'], ['full', 'allowance is exhausted'],
    ['empty', 'No eligible mock fixture'], ['unavailable', 'mock backend is unavailable'], ['ok', 'preserved a synthetic forecast']
  ]) {
    backendMode = mode;
    assert.equal(await js(`(() => {
      document.querySelector('[data-rw=analyze]').click();
      return document.getElementById('researchWorkflow').getAttribute('aria-busy');
    })()`), 'true');
    await wait("document.querySelector('[data-rw=status]').textContent.includes(" + JSON.stringify(message) + ")");
    assert.equal(await js("document.querySelectorAll('[data-rw=forecasts] .rc-card').length"), mode === 'ok' ? 8 : 0);
  }
  assert.equal(backendCalls, 6);
  assert.match(await js("document.querySelector('[data-rw=overview]').textContent"), /Preserved forecasts: 1.*Pending forecasts: Unavailable/);
  assert.match(await js("document.querySelector('[data-rw=summary]').textContent"), /demo-fixture-\d+.*Timing unverified/);
  assert.ok(await fit());
  for (const width of [320, 390]) {
    await dimensions(width, 1050, true);
    await wait('innerWidth === ' + width);
    assert.ok(await fit());
  }
  await dimensions(1080, 1300, false);
  reviewMode = 'disabled';
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('mock backend is disabled')");
  reviewMode = 'partial';
  await js("document.querySelector('[data-rw=review]').click(); document.querySelector('[data-rw=review]').dispatchEvent(new Event('click'));");
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Partial synthetic review')");
  assert.equal(reviewCalls, 3);
  assert.match(await workflowSummary(), /Newly reconciled: 1.*Unresolved this review: 1.*Due forecasts remain.*Future or deferred forecasts waiting.*Bounded evaluation/);
  assert.match(await js("document.querySelector('[data-rw=results] .rc-card').textContent"), /Signed error -1.00/);
  await screenshot('completed-games-desktop.png');
  await dimensions(390, 1050, true);
  await wait('innerWidth === 390');
  assert.deepEqual(await changeBackendScenario(), [true, true]);
  assert.equal(await js("document.querySelector('[data-rw=review]').disabled"), false);
  assert.equal(reviewCalls, 3);
  reviewMode = 'ok';
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Errors are descriptive')");
  assert.match(await workflowSummary(), /Already reviewed: 1/);
  assert.ok(await fit());
  await screenshot('completed-games-android-390.png');
  assert.equal(reviewCalls, 4);
  await js("document.querySelector('[data-rw=forecasts] details').open=true");
  const oldForecast = await workflowSummary();
  await click('[data-rw=analyze]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('preserved a synthetic forecast')");
  assert.equal(await js("document.querySelector('[data-rw=forecasts] details').open"), true);
  mockTime += 86400000;
  await click('[data-rw=analyze]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('preserved a synthetic forecast')");
  assert.equal(await js("document.querySelector('[data-rw=forecasts] details').open"), false);
  assert.notEqual(await workflowSummary(), oldForecast);
  assert.equal(external.length, mockExternal);
  assert.equal(await js('fixtureFirestoreCalls'), 1);
  assert.deepEqual(pageErrors, []);
  await call('Page.navigate', { url: origin + prefix + '?researchPrototype=1&researchBackend=retained' });
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Live acquisition disabled')");
  await click('[data-tab=research]');
  assert.deepEqual(await changeBackendScenario(), [true, true]);
  assert.equal(retainedCalls, 0);
  await click('[data-rw=analyze]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Retained genuine forecast replay')");
  await click('[data-rw=review]');
  await wait("document.querySelector('[data-rw=status]').textContent.includes('Retained genuine review')");
  assert.equal(retainedCalls, 2);
  assert.match(await js("document.querySelector('[data-rw=overview]').textContent"), /Preserved forecasts: Unavailable.*Completed evaluations: 1/);
  assert.ok(await fit());
  assert.deepEqual(pageErrors, []);
  console.log('Chromium passed existing startup, navigation, report import and synthetic review, plus local mock analysis, error states and desktop/mobile layout.');
  console.log('Screenshots: ' + output);
} finally {
  webSocket?.close();
  chrome.kill();
  server.close();
  await delay(500);
  const inside = relative(resolve(tmpdir()), resolve(scratch));
  if (inside.startsWith('nba-research-center-browser-') && !inside.includes('/') && !inside.includes('\\')) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}
